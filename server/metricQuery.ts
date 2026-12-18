// Reads active observations for a period, honouring each source's real coverage.
import { query } from "./db";
import { DateRange, addDays, comparisonPeriod, ComparisonKind, dayCount, equivalentElapsed } from "../shared/dates";
import { resolveCoverage, periodWithin, AvailablePeriod, CoverageResult } from "../shared/coverage";
import { Fig, fig, missing, notApplicable, sumFigs, ratio, change, Change, purchaseCpa, Unit, Direction } from "../shared/metrics";

type ObsRow = { metric_key: string; scope_key: string; period_start: string; period_end: string; granularity: any; timezone: string;
  value: number | null; value_state: Fig["state"]; completeness: string; collected_at: string | null; source_id: string };

export type MetricDef = { key: string; label: string; unit: Unit; kind: "base" | "derived" | "reported_ratio"; good_direction: Direction; numerator: string | null; denominator: string | null };

let defsCache: Map<string, MetricDef> | null = null;
export async function metricDefs() {
  if (!defsCache) defsCache = new Map((await query<MetricDef>("select key, label, unit, kind, good_direction, numerator, denominator from metric_definitions")).map((d) => [d.key, d]));
  return defsCache;
}
export const _resetDefsCache = () => { defsCache = null; };

export async function observationsFor(business: string, metrics: string[], scope: string, range: DateRange) {
  return query<ObsRow>(
    `select metric_key, scope_key, to_char(period_start,'YYYY-MM-DD') as period_start, to_char(period_end,'YYYY-MM-DD') as period_end, granularity, timezone,
            value::float8 as value, value_state, completeness, collected_at, source_id
       from observations where status = 'active' and business_id = $1 and metric_key = any($2) and scope_key = $3
        and period_end >= $4 and period_start <= $5 order by period_start`,
    [business, metrics, scope, range.start, range.end]);
}

/** Carries source completeness onto a figure: incomplete data makes it incomplete; provisional or partial is flagged. */
export function withCompleteness(v: Fig, completeness: string[]): Fig {
  if (v.value === null) return v;
  if (completeness.includes("incomplete") && v.state === "value") return { ...v, state: "incomplete", note: v.note ?? "Source marked the data incomplete" };
  const flag = completeness.includes("provisional") ? "provisional" : completeness.includes("partial") ? "partial" : undefined;
  return flag ? { ...v, flag } : v;
}

export type MetricResult = { key: string; label: string; unit: Unit; value: Fig & { display?: string }; coverage: CoverageResult; timezone: string | null; covered: DateRange | null;
  /** The sources of the observations the value was calculated from. */
  sourceIds?: string[];
  /** For a rate calculated from counts: the two totals it divides (as stored, never rounded). Absent for a rate
   *  reported as a rate (month or week figure), which has no counts. */
  counts?: { numerator: { key: string; value: Fig }; denominator: { key: string; value: Fig } } };

/**
 * Which source a figure is taken from when more than one reports the same metric for the same period. Lower wins.
 * The weekly report submission (intake sheet or API) is the authority for its weeks; the EOS scorecard's columns fill
 * the weeks it hasn't sent. Two different sources of the same rank still conflict (never added, never picked between).
 */
const SOURCE_RANK: Record<string, number> = { "submission.api": 1, "sheet.intake": 1, "manual.upload": 1, "sheet.daily_analytics": 2, "sheet.eos_scorecard": 3 };
const rankOf = (source: string) => SOURCE_RANK[source] ?? 2;
export function preferSources<T extends { metric_key: string; period_start: string; period_end: string; granularity: any; source_id: string }>(rows: T[]): T[] {
  const best = new Map<string, number>();
  const key = (r: T) => `${r.metric_key}|${r.period_start}|${r.period_end}|${r.granularity}`;
  for (const r of rows) { const k = key(r), v = rankOf(r.source_id); if (!best.has(k) || v < best.get(k)!) best.set(k, v); }
  return rows.filter((r) => rankOf(r.source_id) === best.get(key(r)));
}

/** Base metric total over a range, or a typed reason why it cannot be given. */
export function baseTotal(rows: ObsRow[], metric: string, range: DateRange): { value: Fig; coverage: CoverageResult; timezone: string | null; covered: DateRange | null; sourceIds: string[] } {
  const mine = preferSources(rows.filter((r) => r.metric_key === metric));
  // The same figure for the same period from more than one source is never added together.
  const seen = new Map<string, Set<string>>();
  for (const r of mine.filter((r) => periodWithin({ start: r.period_start, end: r.period_end, granularity: r.granularity }, range))) {
    const k = `${r.period_start}|${r.period_end}|${r.granularity}`;
    seen.set(k, (seen.get(k) ?? new Set()).add(r.source_id));
  }
  if ([...seen.values()].some((v) => v.size > 1)) {
    const cov: CoverageResult = { status: "unsupported", reason: "Reported by more than one source for the same period" };
    return { value: missing(cov.reason), coverage: cov, timezone: null, covered: null, sourceIds: [] };
  }
  const avail: (AvailablePeriod & { row: ObsRow })[] = mine.map((r) => ({ start: r.period_start, end: r.period_end, granularity: r.granularity, completeness: r.completeness, known: r.value_state === "value", row: r }));
  const cov = resolveCoverage(range, avail);
  if (cov.status === "unsupported") return { value: missing(cov.reason), coverage: cov, timezone: null, covered: null, sourceIds: [] };
  const used = (cov.periods as typeof avail).map((p) => p.row);
  let v = sumFigs(used.map((r) => ({ state: r.value_state, value: r.value })));
  if (cov.status === "gaps" && v.state === "value") v = { state: "incomplete", value: v.value, note: cov.note };
  v = withCompleteness(v, used.map((r) => r.completeness));
  const tz = used[0]?.timezone ?? null;
  const covered = used.length ? { start: used[0].period_start, end: used[used.length - 1].period_end } : null;
  // Provenance: only the observations actually summed (a lower-ranked source that lost to another is not named).
  return { value: v, coverage: cov, timezone: tz, covered, sourceIds: [...new Set(used.map((r) => r.source_id))] };
}

/** A metric (base or derived) for a business, scope and range. Derived ratios use matching sums. */
export async function metricValue(business: string, key: string, scope: string, range: DateRange): Promise<MetricResult> {
  const defs = await metricDefs();
  const d = defs.get(key);
  if (!d) throw new Error(`unknown metric ${key}`);
  if (d.kind === "base") {
    const rows = await observationsFor(business, [key], scope, range);
    const t = baseTotal(rows, key, range);
    return { key, label: d.label, unit: d.unit, ...t };
  }
  if (d.kind === "reported_ratio") {
    const rows = await observationsFor(business, [key], scope, range);
    const exact = rows.filter((r) => r.period_start === range.start && r.period_end === range.end);
    const cov = resolveCoverage(range, rows.map((r) => ({ start: r.period_start, end: r.period_end, granularity: r.granularity })));
    if (exact.length === 1) return { key, label: d.label, unit: d.unit, value: { state: exact[0].value_state, value: exact[0].value, note: "As reported, at its original scope" }, coverage: cov, timezone: exact[0].timezone, covered: range, sourceIds: [exact[0].source_id] };
    return { key, label: d.label, unit: d.unit, value: missing("Reported ratios are shown only for their exact original period"), coverage: cov, timezone: null, covered: null };
  }
  if (key === "margin") {
    const g = grossMarginFromRows(await marginRows(business, scope, range), range);
    return { key, label: d.label, unit: d.unit, value: g.value, coverage: g.coverage, timezone: g.timezone, covered: g.covered, sourceIds: g.sourceIds };
  }
  const rows = await observationsFor(business, [d.numerator!, d.denominator!, key], scope, range);
  // A rate reported for exactly this month (the EOS scorecard's month column) is used as reported: its counts are
  // only stored by week, and a week running past the month is never split.
  const monthRate = rows.filter((r) => r.metric_key === key && r.granularity === "month" && r.period_start === range.start && r.period_end === range.end);
  if (monthRate.length === 1 && key !== "cpa" && key !== "roas") {
    const r = monthRate[0];
    const value = withCompleteness({ state: r.value_state, value: r.value, note: "Month figure from the EOS scorecard" }, [r.completeness]);
    return { key, label: d.label, unit: d.unit, value, coverage: { status: "supported", granularity: "month", periods: [{ start: r.period_start, end: r.period_end, granularity: "month" }], partial: false }, timezone: r.timezone, covered: range, sourceIds: [r.source_id] };
  }
  const n = baseTotal(rows, d.numerator!, range), m = baseTotal(rows, d.denominator!, range);
  const value = key === "cpa" ? purchaseCpa(n.value, m.value) : ratio(n.value, m.value);
  // No counts for the range, but a rate reported for exactly this week (the EOS scorecard's week column): shown as
  // reported. Counts, when they exist for the range, always win.
  if (value.state === "missing" && key !== "cpa" && key !== "roas") {
    const weekRate = preferSources(rows.filter((r) => r.metric_key === key && r.granularity === "week" && r.period_start === range.start && r.period_end === range.end));
    if (weekRate.length === 1) {
      const r = weekRate[0];
      const v = withCompleteness({ state: r.value_state, value: r.value, note: "Week figure from the EOS scorecard" }, [r.completeness]);
      return { key, label: d.label, unit: d.unit, value: v, coverage: { status: "supported", granularity: "week", periods: [{ start: r.period_start, end: r.period_end, granularity: "week" }], partial: false }, timezone: r.timezone, covered: range, sourceIds: [r.source_id] };
    }
  }
  return { key, label: d.label, unit: d.unit, value, coverage: n.coverage.status !== "supported" ? n.coverage : m.coverage, timezone: n.timezone ?? m.timezone, covered: n.covered,
    sourceIds: value.value === null ? [] : [...new Set([...n.sourceIds, ...m.sourceIds])],
    counts: { numerator: { key: d.numerator!, value: n.value }, denominator: { key: d.denominator!, value: m.value } } };
}

export type Latest = { period: DateRange; granularity: string; value: Fig; outside: DateRange[]; earlier?: boolean; sourceIds?: string[] };
export type Compared = MetricResult & { prior: Fig; priorRange: DateRange | null; change: Change; partialNote?: string; latest?: Latest };

/** How far back an earlier reported period is still offered as "latest reported" (about two months). */
const EARLIER_DAYS = 62;

/**
 * When a range can't be answered, the most recent reported figure, with its own dates, so the page can show it
 * clearly labelled instead of a bare "Missing". It is never counted toward the range. First a period touching the
 * range (outside = its days that fall outside the range); otherwise the latest whole period before the range
 * (earlier = true), for example last week's ad spend when this week's has not arrived yet.
 */
export async function latestFigure(business: string, key: string, scope: string, range: DateRange, cov: CoverageResult): Promise<Latest | undefined> {
  if (cov.status !== "unsupported") return undefined;
  const near = [...(cov.nearest ?? [])].sort((a, b) => (a.end < b.end ? 1 : -1));
  for (const p of near) {
    const r = await metricValue(business, key, scope, p);
    if (r.value.state === "value" && r.value.value !== null && r.coverage.status === "supported") {
      const outside: DateRange[] = [];
      if (p.start < range.start) outside.push({ start: p.start, end: addDays(range.start, -1) });
      if (p.end > range.end) outside.push({ start: addDays(range.end, 1), end: p.end });
      return { period: p, granularity: r.coverage.granularity, value: r.value, outside, sourceIds: r.sourceIds };
    }
  }
  if (near.length) return undefined;
  const d = (await metricDefs()).get(key);
  if (!d) return undefined;
  const metrics = d.kind === "derived" ? [key, d.numerator!, d.denominator!] : [key];
  const periods = await query<{ start: string; end: string }>(
    `select distinct to_char(period_start,'YYYY-MM-DD') as start, to_char(period_end,'YYYY-MM-DD') as end
       from observations where status = 'active' and business_id = $1 and metric_key = any($2) and scope_key = $3
        and granularity in ('week', 'month') and period_end < $4 and period_end >= $5
      order by 2 desc, 1 desc limit 6`,
    [business, metrics, scope, range.start, addDays(range.start, -EARLIER_DAYS)]);
  for (const p of periods) {
    const r = await metricValue(business, key, scope, p);
    if (r.value.state === "value" && r.value.value !== null && r.coverage.status === "supported")
      return { period: p, granularity: r.coverage.granularity, value: r.value, outside: [], earlier: true, sourceIds: r.sourceIds };
  }
  return undefined;
}

export type SourceRef = { id: string; label: string; updatedAt: string | null };
/** Names (and last update) of the sources a figure was calculated from. */
export async function sourceRefs(ids: string[]): Promise<SourceRef[]> {
  if (!ids.length) return [];
  return query<SourceRef>(
    `select s.id, s.label, (select max(r.collected_at) from import_runs r where r.source_id = s.id and r.outcome = 'accepted') as "updatedAt"
       from source_connections s where s.id = any($1::text[]) order by s.label`, [ids]);
}

/** Current vs comparison. For partial current coverage the comparison uses the same elapsed days. */
export async function compared(business: string, key: string, scope: string, range: DateRange, kind: ComparisonKind | null): Promise<Compared & { sources: SourceRef[] }> {
  const r = await comparedInner(business, key, scope, range, kind);
  // The figure shown names its own sources: the current value's, or the latest reported figure's when that is shown.
  const ids = r.value.value !== null ? r.sourceIds ?? [] : r.latest?.sourceIds ?? [];
  return { ...r, sources: await sourceRefs(ids) };
}

async function comparedInner(business: string, key: string, scope: string, range: DateRange, kind: ComparisonKind | null): Promise<Compared> {
  const defs = await metricDefs();
  const d = defs.get(key)!;
  const cur = await metricValue(business, key, scope, range);
  const latest = cur.value.state === "missing" ? await latestFigure(business, key, scope, range, cur.coverage) : undefined;
  if (!kind) return { ...cur, prior: missing(), priorRange: null, change: change(cur.value, missing(), d.unit, d.good_direction), latest };
  let cmp: DateRange = comparisonPeriod(range, kind);
  let partialNote: string | undefined;
  if (cur.coverage.status === "gaps" || (cur.covered && cur.covered.end < range.end && cur.covered.start === range.start)) {
    const through = cur.coverage.status === "gaps" ? lastContiguous(range, cur.coverage.missingDays) : cur.covered!.end;
    if (through) {
      const e = equivalentElapsed(range, cmp, through);
      cmp = e.comparison;
      partialNote = `Current data covers ${e.elapsedDays} of ${dayCount(range)} days; the comparison uses the same ${e.elapsedDays} days.`;
      const cur2 = await metricValue(business, key, scope, e.current);
      const prior = await metricValue(business, key, scope, cmp);
      return { ...cur2, prior: prior.value, priorRange: cmp, change: change(cur2.value, prior.value, d.unit, d.good_direction), partialNote };
    }
  }
  const prior = await metricValue(business, key, scope, cmp);
  return { ...cur, prior: prior.value, priorRange: cmp, change: change(cur.value, prior.value, d.unit, d.good_direction), partialNote, latest };
}

function lastContiguous(range: DateRange, missingDays: string[]): string | null {
  const miss = new Set(missingDays);
  if (miss.has(range.start)) return null;
  let d = range.start;
  while (d < range.end && !miss.has(addDays(d, 1))) d = addDays(d, 1);
  return d;
}

/** Trend points in the source's own periods (daily data grouped into blocks the length of the selected range). */
export async function trend(business: string, key: string, scope: string, end: string, points = 8, blockDays = 7) {
  const defs = await metricDefs();
  const d = defs.get(key)!;
  const span: DateRange = { start: addDays(end, -(points * Math.max(blockDays, 31))), end };
  const metrics = d.kind === "derived" ? [d.numerator!, d.denominator!] : [key];
  const rows = await observationsFor(business, metrics, scope, span);
  const base = rows.filter((r) => r.metric_key === metrics[0]);
  const gran = base.length ? base[base.length - 1].granularity : null;
  let periods: DateRange[] = [];
  if (gran === "day") {
    for (let i = points - 1; i >= 0; i--) { const e = addDays(end, -i * blockDays); periods.push({ start: addDays(e, -(blockDays - 1)), end: e }); }
  } else {
    const seen = new Set<string>();
    periods = base.filter((r) => r.period_end <= end && r.granularity !== "rolling_30").map((r) => ({ start: r.period_start, end: r.period_end }))
      .filter((p) => (seen.has(p.start + p.end) ? false : (seen.add(p.start + p.end), true))).slice(-points);
  }
  const mRows = key === "margin" ? await marginRows(business, scope, span) : [];
  const out = periods.map((p) => {
    if (key === "margin") return { ...p, value: grossMarginFromRows(mRows, p).value };
    if (d.kind !== "derived") { const t = baseTotal(rows, key, p); return { ...p, value: t.value }; }
    const n = baseTotal(rows, d.numerator!, p), m = baseTotal(rows, d.denominator!, p);
    return { ...p, value: key === "cpa" ? purchaseCpa(n.value, m.value) : ratio(n.value, m.value) };
  });
  return { key, label: d.label, unit: d.unit, granularity: gran, timezone: rows[0]?.timezone ?? null, points: out };
}

export { fig, notApplicable };

// ------------------------------------------------------------ gross margin
// Gross margin = gross profit / the revenue basis sent in the SAME submission (import run). Profit and basis must also
// match on integration (source, submitter, envelope source), business, period, granularity, timezone and accounting scope.
// Anything else (missing, mismatched, zero, several integrations) makes margin unavailable with a reason.
// It never falls back to business revenue.
export type MarginRow = ObsRow & { submitter: string; submission_source: string; import_run_id: string };

export async function marginRows(business: string, scope: string, range: DateRange) {
  return query<MarginRow>(
    `select o.metric_key, o.scope_key, to_char(o.period_start,'YYYY-MM-DD') as period_start, to_char(o.period_end,'YYYY-MM-DD') as period_end,
            o.granularity, o.timezone, o.value::float8 as value, o.value_state, o.completeness, o.collected_at, o.source_id, i.submitter, i.submission_source, o.import_run_id::text as import_run_id
       from observations o join import_runs i on i.id = o.import_run_id
      where o.status = 'active' and o.business_id = $1 and o.metric_key in ('gross_profit', 'gross_profit_revenue_basis') and o.scope_key = $2
        and o.period_end >= $3 and o.period_start <= $4 order by o.period_start`,
    [business, scope, range.start, range.end]);
}

const unavailable = (note: string): Fig => ({ state: "missing", value: null, note });
const owner = (r: MarginRow) => `${r.source_id}|${r.submitter}|${r.submission_source}`;

export function grossMarginFromRows(rows: MarginRow[], range: DateRange): { value: Fig; coverage: CoverageResult; timezone: string | null; covered: DateRange | null; sourceIds?: string[] } {
  const profit = rows.filter((r) => r.metric_key === "gross_profit");
  const inRange = profit.filter((r) => periodWithin({ start: r.period_start, end: r.period_end, granularity: r.granularity }, range));
  const periodOwners = new Map<string, Set<string>>();
  for (const r of inRange) { const k = `${r.period_start}|${r.period_end}|${r.granularity}`; periodOwners.set(k, (periodOwners.get(k) ?? new Set()).add(owner(r))); }
  if ([...periodOwners.values()].some((o) => o.size > 1))
    return { value: unavailable("Gross profit for this period comes from more than one integration"), coverage: { status: "unsupported", reason: "Reported by more than one integration" }, timezone: null, covered: null };
  const avail = profit.map((r) => ({ start: r.period_start, end: r.period_end, granularity: r.granularity, completeness: r.completeness, known: r.value_state === "value", row: r }));
  const cov = resolveCoverage(range, avail);
  if (cov.status === "unsupported") return { value: unavailable(cov.reason), coverage: cov, timezone: null, covered: null };
  const used = (cov.periods as typeof avail).map((p) => p.row);
  const covered = used.length ? { start: used[0].period_start, end: used[used.length - 1].period_end } : null;
  const done = (v: Fig) => ({ value: v, coverage: cov, timezone: used[0]?.timezone ?? null, covered, sourceIds: v.value === null ? [] : [...new Set(used.map((r) => r.source_id))] });
  if (new Set(used.map(owner)).size > 1) return done(unavailable("Gross profit for this period comes from more than one integration"));
  const bases: MarginRow[] = [];
  for (const p of used) {
    // Profit and basis must come from the same import run: a basis sent separately, even by the same integration
    // with identical dates, timezone and scope, never pairs with a profit figure.
    const sameOwnerPeriod = rows.filter((b) => b.metric_key === "gross_profit_revenue_basis" && b.import_run_id === p.import_run_id && owner(b) === owner(p) && b.period_start === p.period_start
      && b.period_end === p.period_end && b.granularity === p.granularity && b.scope_key === p.scope_key);
    if (!sameOwnerPeriod.length) return done(unavailable("No revenue basis was sent in the same submission as this gross profit"));
    const b = sameOwnerPeriod.find((x) => x.timezone === p.timezone);
    if (!b) return done(unavailable("The revenue basis uses a different timezone from the gross profit"));
    bases.push(b);
  }
  const num = sumFigs(used.map((r) => ({ state: r.value_state, value: r.value })));
  const den = sumFigs(bases.map((r) => ({ state: r.value_state, value: r.value })));
  if (num.value === null) return done(unavailable("Gross profit is missing"));
  if (den.value === null) return done(unavailable("The revenue basis is missing"));
  if (den.value === 0) return done(unavailable("The revenue basis is zero"));
  let v: Fig = { state: num.state === "value" && den.state === "value" && cov.status === "supported" ? "value" : "incomplete", value: num.value / den.value };
  if (v.state === "incomplete") v.note = cov.status === "gaps" ? cov.note : "Gross profit or its revenue basis is incomplete";
  v = withCompleteness(v, [...used, ...bases].map((r) => r.completeness));
  return done(v);
}
