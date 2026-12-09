import { GP_SCOPE, GP_SCOPE_LABEL, GP_SOURCE_ID } from "../adapters/grossProfit";
import { PB_SOURCE_ID } from "../adapters/plantBreakdown";
import { TT_SOURCE_ID } from "../adapters/taskTracker";
import { CG_SCOPE, CG_SOURCE_ID, corporateSampleSignups, corporateWorkflow } from "../adapters/corporateGifting";
import type { Router } from "../router";
import { trackerWorkRows } from "../trackerTasks";
import { query, one } from "../db";
import { badRequest, notFound } from "../http";
import { compared, trend, metricDefs, metricValue, observationsFor, baseTotal, sourceRefs } from "../metricQuery";
import { DateRange, isIsoDate, addDays, eachDay, dayCount, comparisonPeriod, ComparisonKind, todayIn, OPERATIONS_TZ, formatRange, dueReportWeek } from "../../shared/dates";
import { Fig, fig, missing, notApplicable, sumFigs, ratio, purchaseCpa, change } from "../../shared/metrics";
import { rankingScopeLabel, totalWithBreakdown, trackedChannels } from "../../shared/scope";
import { periodWithin } from "../../shared/coverage";
import { vendorProfitFor, vendorProfitWithheld } from "../vendorProfit";

const BUSINESSES = ["sb", "p2s", "perksradar"] as const;
const HEADLINE: Record<string, string[]> = {
  sb: ["revenue", "orders", "aov", "conversion_rate", "ad_spend"],
  p2s: ["revenue", "orders", "aov", "ad_spend"],
  perksradar: ["signups", "cards_added", "reminders_sent", "emails_opened"],
};
const TREND_METRICS: Record<string, string[]> = {
  sb: ["revenue", "orders", "aov", "add_to_cart_rate", "checkout_rate", "conversion_rate", "ad_spend", "cpa", "roas", "bot_sessions"],
  p2s: ["revenue", "orders", "aov", "ad_spend", "roas"],
  perksradar: ["signups", "cards_added", "emails_opened", "emails_clicked"],
};

export function periodFromQuery(url: URL): { range: DateRange; compare: ComparisonKind | null } | null {
  const s = url.searchParams.get("start"), e = url.searchParams.get("end");
  const c = url.searchParams.get("compare") as ComparisonKind | "none" | null;
  if (s || e) {
    if (!isIsoDate(s) || !isIsoDate(e) || e < s) throw badRequest("Use start and end as YYYY-MM-DD with end on or after start.");
    if (Number(e.slice(0, 4)) - Number(s.slice(0, 4)) > 2) throw badRequest("Ranges are limited to two years.");
  }
  const compare = c === "none" ? null : c && ["previous_period", "same_dates_last_month", "same_dates_last_year"].includes(c) ? c : "previous_period";
  return s && e ? { range: { start: s, end: e }, compare } : null;
}

/**
 * Default period: the latest full reporting week (Saturday to Friday) one source reported in full for one business:
 * - a weekly report total ("all" revenue) whose period is exactly Saturday to Friday, or
 * - a Saturday-to-Friday week with all seven Daily Analytics revenue totals for the same business, each a reported
 *   figure (a reported zero counts; a day marked missing does not),
 * whichever ends later. Falls back to the latest month total, then the last seven reported days (never an invented range).
 */
export async function defaultRange(): Promise<DateRange | null> {
  const w = await one<{ s: string; e: string }>(
    `select to_char(o.period_start,'YYYY-MM-DD') s, to_char(o.period_end,'YYYY-MM-DD') e
       from observations o join import_runs i on i.id = o.import_run_id
      where o.status = 'active' and o.metric_key = 'revenue' and o.scope_key = 'all' and o.granularity = 'week' and o.value_state = 'value'
        and i.submission_source = 'weekly_report'
        and extract(isodow from o.period_start) = 6 and o.period_end = o.period_start + 6
      order by o.period_end desc limit 1`);
  const dw = await one<{ e: string }>(
    `with d as (
       select business_id, period_start::date as d_day from observations
        where status = 'active' and source_id = 'sheet.daily_analytics' and metric_key = 'revenue' and scope_key = 'all'
          and granularity = 'day' and period_end = period_start and value_state = 'value' and value is not null
        group by business_id, period_start)
     select to_char(f.d_day, 'YYYY-MM-DD') e from d f
      where extract(isodow from f.d_day) = 5
        and (select count(*) from d x where x.business_id = f.business_id and x.d_day between f.d_day - 6 and f.d_day) = 7
      order by f.d_day desc limit 1`);
  const fromDays = dw?.e ? { start: addDays(dw.e, -6), end: dw.e } : null;
  if (w || fromDays) return !w ? fromDays : !fromDays || w.e >= fromDays.end ? { start: w.s, end: w.e } : fromDays;
  const m = await one<{ s: string; e: string }>(
    `select to_char(period_start,'YYYY-MM-DD') s, to_char(period_end,'YYYY-MM-DD') e from observations
      where status = 'active' and metric_key = 'revenue' and granularity = 'month' order by period_end desc limit 1`);
  if (m) return { start: m.s, end: m.e };
  const d = await one<{ e: string }>("select to_char(max(period_end),'YYYY-MM-DD') e from observations where status = 'active' and granularity = 'day'");
  return d?.e ? { start: addDays(d.e, -6), end: d.e } : null;
}

/** One app or sheet: its name and when it last sent data (Task Tracker publishes snapshots instead of import runs). */
export async function sourceRef(id: string): Promise<{ id: string; label: string; updatedAt: string | null } | null> {
  return one(`select s.id, s.label, coalesce((select max(collected_at) from import_runs r where r.source_id = s.id and r.outcome = 'accepted'),
                case when s.id = 'pull.task_tracker' then (select max(generated_at) from tracker_snapshots) end) as "updatedAt"
                from source_connections s where s.id = $1`, [id]);
}

export async function sourceStatus() {
  const rows = await query(
    `select id, label, business_id, kind, status, blocked_reason, last_success_at, last_failure_at, last_error,
            coalesce((select max(collected_at) from import_runs r where r.source_id = s.id and r.outcome = 'accepted'),
                     -- Task Tracker data is published as snapshots, not import runs.
                     case when s.id = 'pull.task_tracker' then (select max(generated_at) from tracker_snapshots) end) as last_collected
       from source_connections s order by label`);
  const sheets = await query("select id, label, role, business_id, year, last_success_at, last_attempt_at, last_error, active from sheet_sources order by year desc nulls last, label");
  const stale = rows.filter((r: any) => r.status === "failing" || (r.status === "ok" && r.last_success_at && Date.now() - new Date(r.last_success_at).getTime() > 8 * 86400_000));
  const weekly = await missingWeeklyFigures(todayIn(OPERATIONS_TZ));
  return { sources: rows, sheets, weekly, staleCount: stale.length + sheets.filter((s: any) => s.last_error).length + (weekly.missing.length ? 1 : 0) };
}

/**
 * Figures expected for every finished Saturday–Friday week (due from the Tuesday after it). A sync that ran fine but
 * brought no figure for the week is not "up to date". A figure counts as received only when BOTH hold:
 * - the dashboard itself gives a clean figure for exactly that week (a value, not missing, not partial or incomplete,
 *   and not a conflict between sources), using the same rules as the cards; and
 * - one source has the whole week: a complete week figure, or complete figures for all 7 days from that one source.
 *   Days pieced together from different sources, missing or incomplete figures never clear the warning.
 */
const WEEKLY_EXPECTED: { business: string; metric: string; inputs: string[]; label: string }[] = [
  { business: "sb", metric: "ad_spend", inputs: ["ad_spend"], label: "Succulents Box advertising spend" },
  { business: "sb", metric: "conversion_rate", inputs: ["conversion_rate", "sessions_converted"], label: "Succulents Box conversion rate" },
  { business: "p2s", metric: "ad_spend", inputs: ["ad_spend"], label: "P2S advertising spend" },
];
export async function missingWeeklyFigures(today: string) {
  const week = dueReportWeek(today);
  const whole = await query<{ business_id: string; metric_key: string }>(
    `select business_id, metric_key from observations
      where status = 'active' and scope_key = 'all' and metric_key = any($1) and period_start >= $2 and period_end <= $3
        and value_state = 'value' and value is not null and completeness = 'complete'
      group by business_id, metric_key, source_id
     having bool_or(granularity = 'week' and period_start = $2 and period_end = $3)
         or count(distinct period_start) filter (where granularity = 'day') = 7`,
    [[...new Set(WEEKLY_EXPECTED.flatMap((e) => e.inputs))], week.start, week.end]);
  const missing: string[] = [];
  for (const e of WEEKLY_EXPECTED) {
    const sourced = whole.some((h) => h.business_id === e.business && e.inputs.includes(h.metric_key));
    const r = sourced ? await metricValue(e.business, e.metric, "all", week) : null;
    const clean = !!r && r.value.state === "value" && r.value.value !== null && r.value.flag !== "partial"
      && r.coverage.status === "supported" && !r.coverage.partial;
    if (!clean) missing.push(e.label);
  }
  return { week: { ...week, label: formatRange(week) }, missing };
}

export async function businessHeadline(b: string, range: DateRange, compare: ComparisonKind | null) {
  const metrics = [];
  for (const k of HEADLINE[b]) metrics.push(await compared(b, k, "all", range, compare));
  return metrics;
}

/** The periods actually included and the days of the range no included period covers (as date ranges). */
export function includedAndGaps(range: DateRange, periods: DateRange[]) {
  const uniq = [...new Map(periods.map((p) => [`${p.start}|${p.end}`, p])).values()].sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
  const have = new Set(uniq.flatMap((p) => eachDay({ start: p.start < range.start ? range.start : p.start, end: p.end > range.end ? range.end : p.end })));
  const gaps: DateRange[] = [];
  for (const d of eachDay(range)) {
    if (have.has(d)) continue;
    const last = gaps[gaps.length - 1];
    if (last && addDays(last.end, 1) === d) last.end = d; else gaps.push({ start: d, end: d });
  }
  return { periods: uniq, gaps, complete: gaps.length === 0 };
}

/**
 * Total ad spend and revenue ÷ ad spend for a business, read from the EOS scorecard only (its month totals, or its
 * weeks wholly inside the range). Revenue ÷ ad spend is the scorecard's own measure ("Ad spent % on total revenue",
 * inverted): all revenue, not ad-attributed sales. It is given only when revenue covers exactly the ad spend's periods.
 */
export async function scorecardAdTotals(b: string, range: DateRange) {
  const rows = (await observationsFor(b, ["ad_spend", "revenue"], "all", range)).filter((r) => r.source_id === EOS_SOURCE_ID);
  const spend = baseTotal(rows, "ad_spend", range), revenue = baseTotal(rows, "revenue", range);
  if (spend.value.value === null) return null;
  const periods = (t: typeof spend) => (t.coverage.status === "unsupported" ? [] : t.coverage.periods.map((p) => ({ start: p.start, end: p.end })));
  const sp = periods(spend), same = JSON.stringify(sp) === JSON.stringify(periods(revenue));
  return {
    spend: spend.value,
    revenue: same ? revenue.value : missing("The scorecard has no revenue for the same periods as the ad spend"),
    roas: same ? ratio(revenue.value, spend.value) : missing("The scorecard has no revenue for the same periods as the ad spend"),
    coverage: includedAndGaps(range, sp),
    source: (await sourceRefs([EOS_SOURCE_ID]))[0] ?? null,
  };
}
const EOS_SOURCE_ID = "sheet.eos_scorecard";

export async function advertising(b: string | null, range: DateRange, includeZero = false) {
  const rows = await query<any>(
    `select c.id, c.business_id, c.platform, c.name, c.external_id,
            p.spend::float8 spend, p.acquisitions::float8 acquisitions, p.conversion_value::float8 conversion_value, p.acquisition_event, p.attribution,
            p.reported_cpa::float8 reported_cpa, p.reported_roas::float8 reported_roas,
            p.daily_budget::float8 daily_budget, p.budget_note, p.granularity,
            to_char(p.period_start,'YYYY-MM-DD') period_start, to_char(p.period_end,'YYYY-MM-DD') period_end, p.timezone,
            (select status from campaign_status_history h where h.campaign_id = c.id order by observed_at desc limit 1) as current_status,
            (select observed_at from campaign_status_history h where h.campaign_id = c.id order by observed_at desc limit 1) as status_observed_at,
            exists (select 1 from campaign_inclusions i where i.campaign_id = c.id) as explicitly_included
       from ad_campaigns c join campaign_performance p on p.campaign_id = c.id and p.status = 'active'
      where ($1::text is null or c.business_id = $1) and p.period_end >= $2 and p.period_start <= $3
      order by c.business_id, c.platform, p.period_start`, [b, range.start, range.end]);
  // Weekly results count toward the range only when all their days are inside it; a campaign reported in several
  // weeks is added up across them. A week running past the range is never split: the campaign's figures are marked
  // incomplete and say which week was left out. A result for exactly the range is used on its own.
  const fitting = rows.filter((r) => periodWithin({ start: r.period_start, end: r.period_end }, range));
  // Whole weeks inside the range first (they carry the week's purchases), then daily results for the days no
  // whole week covers, then anything else.
  const rank = (r: any) => (r.granularity === "week" ? 0 : r.granularity === "day" ? 1 : 2);
  const outside = new Map<string, { start: string; end: string }[]>();
  for (const r of rows) if (!periodWithin({ start: r.period_start, end: r.period_end }, range)) outside.set(r.id, [...(outside.get(r.id) ?? []), { start: r.period_start, end: r.period_end }]);
  const byCampaign = new Map<string, any[]>();
  for (const r of fitting) byCampaign.set(r.id, [...(byCampaign.get(r.id) ?? []), r]);
  const merged = [...byCampaign.values()].map((rs) => {
    const taken = new Set<string>();
    const exact = rs.filter((r) => r.period_start === range.start && r.period_end === range.end);
    // A period that overlaps one already counted is left out, so spend is never counted twice.
    const pool = exact.length ? exact : [...rs].sort((a, b) => rank(a) - rank(b) || a.period_start.localeCompare(b.period_start) || a.period_end.localeCompare(b.period_end));
    const use: any[] = [];
    let overlapped = false;
    for (const r of pool) {
      const days = eachDay({ start: r.period_start, end: r.period_end });
      if (days.some((d) => taken.has(d))) {
        // Daily results inside a week already counted are expected; two results of the same kind overlapping is not.
        if (use.some((u) => u.granularity === r.granularity && u.period_start <= r.period_end && u.period_end >= r.period_start)) overlapped = true;
        continue;
      }
      days.forEach((d) => taken.add(d)); use.push(r);
    }
    use.sort((a, b) => a.period_start.localeCompare(b.period_start));
    const last = use[use.length - 1];
    const sumOf = (k: string) => { const f = sumFigs(use.map((r) => (r[k] === null ? missing() : fig(r[k])))); return f; };
    const single = use.length === 1;
    const attributions = [...new Set(use.map((r) => r.attribution ?? ""))], events = [...new Set(use.map((r) => r.acquisition_event))];
    const mixed = attributions.length > 1 || events.length > 1;
    let spendFig: Fig = sumOf("spend"), acqFig: Fig = sumOf("acquisitions"), valFig: Fig = sumOf("conversion_value");
    if (overlapped && spendFig.value !== null) spendFig = { ...spendFig, state: "incomplete", note: "Some reported periods overlap; each day is counted once" };
    // Weeks running past the range are left out, unless daily results already cover their days inside it.
    const left = exact.length ? [] : (outside.get(last.id) ?? []).filter((p) => eachDay({ start: p.start > range.start ? p.start : range.start, end: p.end < range.end ? p.end : range.end }).some((d) => !taken.has(d)));
    if (left.length) {
      const note = `${left.map((p) => formatRange(p)).join(", ")} ${left.length === 1 ? "runs" : "run"} past this period and ${left.length === 1 ? "is" : "are"} not included (weekly results are never split)`;
      const inc = (f: Fig): Fig => (f.value === null ? f : { ...f, state: "incomplete", note });
      spendFig = inc(spendFig); acqFig = inc(acqFig); valFig = inc(valFig);
    }
    return { ...last, _spend: spendFig,
      _acq: acqFig, _val: valFig, mixed,
      reported_cpa: single ? last.reported_cpa : null, reported_roas: single ? last.reported_roas : null,
      attribution: attributions.length === 1 ? attributions[0] || null : attributions.filter(Boolean).join("; "), acquisition_event: events.length === 1 ? events[0] : events.join("/"),
      periods: use.map((r) => ({ start: r.period_start, end: r.period_end })) };
  }).sort((a, b) => a.business_id.localeCompare(b.business_id) || a.platform.localeCompare(b.platform) || (b._spend.value ?? -1) - (a._spend.value ?? -1));
  const groups = new Map<string, any>();
  for (const r of merged) {
    r.spend = r._spend.value; r.acquisitions = r._acq.value; r.conversion_value = r._val.value;
    // Zero spend is not inactivity; zero-spend rows are hidden from performance tables unless explicitly included.
    if (!includeZero && (r.spend === 0 || r.spend === null) && !r.explicitly_included) continue;
    const key = `${r.business_id}|${r.platform}`;
    if (!groups.has(key)) groups.set(key, { business: r.business_id, platform: r.platform, campaigns: [] });
    const spend: Fig = r._spend, acq: Fig = r._acq, val: Fig = r._val;
    groups.get(key).campaigns.push({
      id: r.id, name: r.name, status: r.current_status ?? "Unknown", statusObservedAt: r.status_observed_at,
      dailyBudget: r.daily_budget === null ? missing(r.budget_note ?? undefined) : { ...fig(r.daily_budget), ...(r.budget_note ? { note: r.budget_note } : {}) },
      spend,
      // Weeks counted with different acquisition events or attribution settings can't share one CPA or ROAS.
      cpa: r.mixed ? missing("Weeks use different acquisition events or attribution") : r.acquisitions === null && r.reported_cpa !== null ? { state: "value", value: r.reported_cpa, note: "As reported" } : purchaseCpa(spend, acq),
      roas: r.mixed ? missing("Weeks use different acquisition events or attribution") : r.conversion_value === null && r.reported_roas !== null ? { state: "value", value: r.reported_roas, note: "As reported" } : ratio(val, spend),
      mixed: r.mixed,
      acquisitionEvent: r.acquisition_event, attribution: r.attribution, explicitlyIncluded: r.explicitly_included, periods: r.periods, _acq: acq, _val: val,
    });
  }
  // Exact month totals per platform (the EOS scorecard's month columns) replace the sum of whole weeks.
  for (const g of groups.values()) {
    const m = await metricValue(g.business, "ad_spend", `platform:${g.platform}`, range);
    if (m.coverage.status === "supported" && (m.coverage.granularity === "month" || m.coverage.granularity === "day") && m.value.value !== null) {
      g.monthSpend = { ...m.value, note: m.coverage.granularity === "month" ? "Month total from the EOS scorecard" : m.value.note };
      g.monthSpendPeriods = m.coverage.periods.map((p) => ({ start: p.start, end: p.end }));
    } else if (m.value.value !== null && m.coverage.status !== "unsupported") {
      // Weeks with no campaign results: the platform's own weekly spend (weekly report, or the EOS scorecard's week
      // columns) fills them. Used only when it covers every day the campaigns cover, plus more, so no campaign spend
      // is dropped. CPA and ROAS then stay on the campaign weeks (see below).
      const campDays = new Set<string>(g.campaigns.flatMap((c: any) => c.periods.flatMap((p: DateRange) => eachDay(p))));
      // Only usable spend counts as covered: a stored row whose figure is missing or incomplete (or a period the source
      // marked partial/provisional) never stands in for known campaign spend. A reported zero is a known figure.
      const usable = m.coverage.periods.filter((p) => p.known !== false && (!p.completeness || p.completeness === "complete"));
      const platDays = new Set(usable.flatMap((p) => eachDay({ start: p.start, end: p.end })));
      // Every contributing figure must be usable. The total may still be incomplete because other selected dates have no
      // report: that label is kept and those dates are listed as gaps.
      if (usable.length === m.coverage.periods.length
        && [...campDays].every((d) => platDays.has(d)) && platDays.size > campDays.size) {
        const fill = "Includes weeks without campaign results, from the platform's weekly spend";
        g.monthSpend = { ...m.value, note: m.value.note ? `${m.value.note}. ${fill}` : fill };
        g.monthSpendPeriods = m.coverage.periods.map((p) => ({ start: p.start, end: p.end }));
        g.purchasesFromCampaigns = true;
      }
    }
  }
  // Platforms with spend but no campaign results in the range (for example months before the weekly report run sent
  // campaigns): the platform's own spend totals (EOS scorecard week and month columns, or the weekly report's totals)
  // are shown on their own, with no campaign list, CPA or ROAS.
  const scopes = await query<{ business_id: string; scope_key: string }>(
    `select distinct business_id, scope_key from observations
      where status = 'active' and metric_key = 'ad_spend' and scope_key like 'platform:%'
        and ($1::text is null or business_id = $1) and period_end >= $2 and period_start <= $3
      order by business_id, scope_key`, [b, range.start, range.end]);
  for (const s of scopes) {
    const platform = s.scope_key.slice("platform:".length);
    const key = `${s.business_id}|${platform}`;
    if (groups.has(key)) continue;
    const m = await metricValue(s.business_id, "ad_spend", s.scope_key, range);
    if (m.coverage.status === "unsupported" || m.value.value === null) continue;
    if (!includeZero && m.value.value === 0) continue;
    const fromEos = (m.sourceIds ?? []).length > 0 && (m.sourceIds ?? []).every((id) => id === "sheet.eos_scorecard");
    const fill = `Platform spend ${fromEos ? "from the EOS scorecard" : "totals"}; no campaign results for this period`;
    groups.set(key, { business: s.business_id, platform, campaigns: [], spendOnly: true,
      monthSpend: { ...m.value, note: m.value.note ? `${m.value.note}. ${fill}` : fill },
      monthSpendPeriods: m.coverage.periods.map((p) => ({ start: p.start, end: p.end })) });
  }
  return [...groups.values()].sort((x, y) => x.business.localeCompare(y.business) || x.platform.localeCompare(y.platform)).map((g) => {
    if (g.spendOnly) {
      const spendPeriods: DateRange[] = g.monthSpendPeriods;
      const none = missing("No campaign results for this period");
      const out = { business: g.business, platform: g.platform, campaigns: [], spendOnly: true,
        totals: { spend: g.monthSpend as Fig, cpa: none, roas: none }, period: range, reportedPeriods: [] as DateRange[],
        coverage: { spend: includedAndGaps(range, spendPeriods), purchases: null } };
      return out;
    }
    // Platform totals only when every campaign shares the same acquisition event and attribution.
    const events = new Set(g.campaigns.map((c: any) => `${c.acquisitionEvent}|${c.attribution ?? ""}`));
    const campSpend = sumFigs(g.campaigns.map((c: any) => c.spend));
    const spend: Fig = g.monthSpend ?? campSpend;
    // CPA and ROAS need purchases for the same days as the spend: with a month total but campaign weeks left out,
    // they are withheld rather than mixing a full month of spend with part of its purchases.
    const sameDays = !g.monthSpend || campSpend.state === "value";
    const fromCampaigns = !!g.purchasesFromCampaigns;
    const totals = fromCampaigns
      // Spend covers more weeks than the campaign results: CPA and ROAS use the campaign weeks' own spend and purchases.
      ? events.size === 1 && !g.campaigns.some((c: any) => c.mixed)
        ? { spend, cpa: purchaseCpa(campSpend, sumFigs(g.campaigns.map((c: any) => c._acq))), roas: ratio(sumFigs(g.campaigns.map((c: any) => c._val)), campSpend) }
        : { spend, cpa: missing("Campaigns use different acquisition events or attribution"), roas: missing("Campaigns use different attribution") }
      : !sameDays
      ? { spend, cpa: missing("Purchases are reported by week; a week running past this period is not included"), roas: missing("Purchases are reported by week; a week running past this period is not included") }
      : events.size === 1 && !g.campaigns.some((c: any) => c.mixed)
      ? { spend, cpa: purchaseCpa(spend, sumFigs(g.campaigns.map((c: any) => c._acq))), roas: ratio(sumFigs(g.campaigns.map((c: any) => c._val)), spend) }
      : { spend, cpa: missing("Campaigns use different acquisition events or attribution"), roas: missing("Campaigns use different attribution") };
    const spendPeriods: DateRange[] = g.monthSpendPeriods ?? [];
    delete g.monthSpend; delete g.monthSpendPeriods; delete g.purchasesFromCampaigns;
    g.campaigns.forEach((c: any) => { delete c._acq; delete c._val; delete c.mixed; });
    const weeks = [...new Map(g.campaigns.flatMap((c: any) => c.periods).map((p: any) => [p.start + p.end, p])).values()].sort((a: any, b: any) => (a.start < b.start ? -1 : 1)) as DateRange[];
    g.campaigns.forEach((c: any) => { delete c.periods; });
    // What the figures actually cover: spend may be a month total while purchases (CPA, ROAS) come from the
    // campaign weeks, so each gets its own included periods and gaps. Withheld CPA/ROAS has no coverage.
    const coverage = {
      spend: includedAndGaps(range, spendPeriods.length ? spendPeriods : weeks),
      purchases: totals.cpa.value === null && totals.roas.value === null ? null : includedAndGaps(range, weeks),
    };
    return { ...g, totals, period: range, reportedPeriods: weeks, coverage };
  });
}

export async function promotionsSummary(b: string | null, today: string) {
  const rows = await query<any>(
    `select p.id, p.business_id, p.kind, p.title, to_char(p.start_date,'YYYY-MM-DD') start_date, to_char(p.end_date,'YYYY-MM-DD') end_date, p.offer, p.code,
            p.execution_status, p.owner, p.review_state, to_char(p.prep_deadline,'YYYY-MM-DD') prep_deadline, p.missing_from_source_since,
            (select count(*) from tasks t where t.promotion_id = p.id and t.status <> 'cancelled')::int as task_count,
            (select count(*) from tasks t where t.promotion_id = p.id and t.status = 'done')::int as task_done
       from promotions p
      where ($1::text is null or p.business_id = $1) and p.kind in ('promotion','special_collection','launch')
        and p.end_date >= $2 and p.start_date <= ($2::date + 45)
      order by p.start_date`, [b, today]);
  return {
    current: rows.filter((r) => r.start_date <= today),
    upcoming: rows.filter((r) => r.start_date > today),
    note: "Being inside its dates does not mean a promotion launched. Execution status is recorded separately.",
  };
}

export async function workSummary(b: string | null, today: string) {
  // Dashboard tasks plus read-only Task Tracker records (one-time tasks and occurrences, never whole series).
  const tracker = await trackerWorkRows(b, today);
  const own = await query<any>(
    `select t.id, t.title, t.business_id, t.activity, t.owner, t.status, to_char(t.due_date,'YYYY-MM-DD') due_date, t.promotion_id, t.completed_at, t.recurrence
       from tasks t where ($1::text is null or t.business_id = $1) and (t.status <> 'done' or t.completed_at > now() - interval '14 days') and t.status <> 'cancelled'
      order by t.due_date nulls last limit 400`, [b]);
  const rows = [...own.map((r: any) => ({ ...r, source: "dashboard", read_only: false })), ...tracker];
  const acts = await query<any>(
    `select a.business_id, a.activity_type, a.name, a.count::float8 count, a.count_unit, to_char(a.period_start,'YYYY-MM-DD') period_start, to_char(a.period_end,'YYYY-MM-DD') period_end, a.link
       from activities a where a.status = 'active' and ($1::text is null or a.business_id = $1) and a.period_end >= ($2::date - 35) order by a.period_end desc, a.name limit 60`, [b, today]);
  const soon = addDays(today, 7);
  return {
    // The dates each list covers, and when Task Tracker last published, so tracker items show their period.
    windows: { dueSoon: { start: today, end: soon }, recentlyCompleted: { start: addDays(today, -14), end: today }, activitiesFrom: addDays(today, -35) },
    trackerSource: tracker.length ? await sourceRef(TT_SOURCE_ID) : null,
    inProgress: rows.filter((r) => r.status === "in_progress"),
    dueSoon: rows.filter((r) => r.status !== "done" && r.due_date && r.due_date <= soon),
    overdue: rows.filter((r) => r.status !== "done" && r.due_date && r.due_date < today),
    waiting: rows.filter((r) => r.status === "waiting"),
    recentlyCompleted: rows.filter((r) => r.status === "done"),
    activities: acts,
  };
}

// When no product report matches the selected dates exactly (product reports are saved
// monthly or month-to-date, so a Saturday–Friday week usually has none), pick the saved
// period that best stands in for it: the shortest one covering the whole range, otherwise
// the one overlapping it most (ties: shorter, then later). Null when nothing overlaps.
export function nearestPeriod(range: DateRange, periods: DateRange[]): DateRange | null {
  const days = (r: DateRange) => dayCount(r);
  const overlap = (r: DateRange) => {
    const s = r.start > range.start ? r.start : range.start, e = r.end < range.end ? r.end : range.end;
    return s <= e ? dayCount({ start: s, end: e }) : 0;
  };
  const covers = (r: DateRange) => r.start <= range.start && r.end >= range.end;
  const cand = periods.filter((r) => overlap(r) > 0);
  if (!cand.length) return null;
  cand.sort((a, b) => Number(covers(b)) - Number(covers(a))
    || (covers(a) ? 0 : overlap(b) - overlap(a))
    || days(a) - days(b) || (a.end < b.end ? 1 : a.end > b.end ? -1 : 0));
  return { start: cand[0].start, end: cand[0].end };
}

export async function productsAndVendors(b: string, requested: DateRange, compare: ComparisonKind | null, filters: { channel?: string; vendor?: string; category?: string } = {}, opts: { nearest?: boolean } = {}) {
  let range = requested;
  let nearest: { requested: DateRange; note: string } | null = null;
  if (opts.nearest !== false) {
    const exact = await one<any>(`select 1 from product_observations where status = 'active' and business_id = $1 and period_start = $2 and period_end = $3 limit 1`, [b, requested.start, requested.end]);
    if (!exact) {
      const periods = await query<DateRange>(
        `select distinct to_char(period_start,'YYYY-MM-DD') as start, to_char(period_end,'YYYY-MM-DD') as end from product_observations
          where status = 'active' and business_id = $1 and period_start <= $3 and period_end >= $2`, [b, requested.start, requested.end]);
      const pick = nearestPeriod(requested, periods);
      if (pick) {
        range = pick;
        nearest = { requested, note: `No product report is saved for ${formatRange(requested)}. Showing the nearest saved report, ${formatRange(pick)}. These figures are for those dates and are not part of the selected period's totals.` };
      }
    }
  }
  const cmp = compare ? comparisonPeriod(range, compare) : null;
  const load = async (r: DateRange) => query<any>(
    `select o.product_id, p.title, p.category, p.genus, p.url, v.id as vendor_id, v.name as vendor, o.channel_scope,
            o.revenue::float8 revenue, o.units::float8 units, o.orders::float8 orders, o.gross_profit::float8 gross_profit, o.cost_state, o.completeness,
            ir.source_id
       from product_observations o join products p on p.id = o.product_id left join vendors v on v.id = p.vendor_id
       join import_runs ir on ir.id = o.import_run_id
      where o.status = 'active' and o.business_id = $1 and o.period_start = $2 and o.period_end = $3
        and ($4::text is null or o.channel_scope = $4) and ($5::text is null or v.id::text = $5) and ($6::text is null or p.category = $6)`,
    [b, r.start, r.end, filters.channel ?? null, filters.vendor ?? null, filters.category ?? null]);
  const cur = await load(range);
  const prior = cmp ? await load(cmp) : [];
  // A product absent from a period that HAS data had zero sales; if the comparison period has no data at all, there is no comparison.
  const priorHasData = prior.length > 0;
  const key = (r: any) => `${r.product_id}|${r.channel_scope}`;
  const priorBy = new Map(prior.map((r) => [key(r), r]));
  const curKeys = new Set(cur.map(key));
  // Profit is only a plain figure when every cost is known. Partial costs are labelled incomplete; missing costs are missing.
  const gpOf = (r: any): Fig => r.cost_state === "complete" && r.gross_profit !== null ? fig(r.gross_profit)
    : r.cost_state === "partial" && r.gross_profit !== null ? { state: "incomplete", value: r.gross_profit, note: "Some costs are missing, so profit is overstated" }
    : r.cost_state === "not_applicable" ? notApplicable() : missing("Cost missing");
  const priorFig = (p: any) => (p ? (p.revenue === null ? missing() : fig(p.revenue)) : priorHasData ? fig(0) : missing("No data for the comparison period"));
  const products: any[] = cur.map((r) => {
    const rev = r.revenue === null ? missing() : fig(r.revenue);
    const gp = gpOf(r);
    return { ...r, revenueFig: rev, grossProfit: gp, margin: gp.value !== null ? ratio(gp, rev) : gp,
      change: change(rev, priorFig(priorBy.get(key(r))), "currency", "up"), isNew: priorHasData && !priorBy.get(key(r)), dropped: false };
  });
  // Products that sold in the comparison period but not now: when this period has data, their sales fell to zero.
  if (cur.length) for (const p of prior) {
    if (curKeys.has(key(p))) continue;
    products.push({ ...p, revenue: 0, units: 0, orders: 0, gross_profit: null, revenueFig: fig(0), grossProfit: notApplicable("No sales this period"),
      margin: notApplicable("No sales this period"), change: change(fig(0), priorFig(p), "currency", "up"), isNew: false, dropped: true });
  }
  const vendors = new Map<string, any>();
  for (const p of products) {
    const k = p.vendor_id ?? "none";
    if (!vendors.has(k)) vendors.set(k, { id: p.vendor_id, name: p.vendor ?? "No vendor", rows: [], prior: [] });
    vendors.get(k).rows.push(p);
  }
  for (const p of prior) vendors.get(p.vendor_id ?? "none")?.prior.push(p);
  const costGap = (r: any) => r.grossProfit.state === "missing" || r.grossProfit.state === "incomplete";
  // Vendor profit for the selected dates (server/vendorProfit.ts).
  const unsupported = [filters.channel ? "channel" : null, filters.category ? "category" : null].filter(Boolean) as string[];
  const vp = unsupported.length
    ? vendorProfitWithheld(`Gross Profit doesn't split vendor profit by ${unsupported.join(" or ")}, so gross profit and margin are not shown while that filter is on. Clear it to see vendor profit for ${formatRange(requested)}.`)
    : await vendorProfitFor(b, requested);
  const profitDatesNote = nearest && !unsupported.length
    ? `No sales report is saved for ${formatRange(requested)}. Revenue, orders, units and change below are from the nearest saved report, ${formatRange(range)}, so they cover different dates from the gross profit and margin (${formatRange(requested)}).`
    : null;
  const vendorRows = [...vendors.values()].map((v) => {
    const revenue = sumFigs(v.rows.map((r: any) => r.revenueFig));
    const priorRev = priorHasData ? (v.prior.length ? sumFigs(v.prior.map((r: any) => (r.revenue === null ? missing() : fig(r.revenue)))) : fig(0)) : missing("No data for the comparison period");
    return {
      id: v.id, name: v.name, revenue,
      orders: sumFigs(v.rows.map((r: any) => (r.orders === null ? missing() : fig(r.orders)))),
      units: sumFigs(v.rows.map((r: any) => (r.units === null ? missing() : fig(r.units)))),
      ...(() => {
        const p = vp.profitFor(v.name);
        return { grossProfit: p.grossProfit, margin: p.margin, profitSource: p.grossProfit.value !== null ? "gross_profit" : null, profitNote: p.note };
      })(),
      missingCostProducts: v.rows.filter(costGap).length,
      droppedProducts: v.rows.filter((r: any) => r.dropped).length,
      change: change(revenue, priorRev, "currency", "up"),
    };
  }).sort((a, b) => (b.revenue.value ?? 0) - (a.revenue.value ?? 0));
  const selling = products.filter((p) => !p.dropped);
  const byRev = [...selling].sort((a, b) => (b.revenue ?? 0) - (a.revenue ?? 0));
  // Profit leaders rank complete figures only; products with partial or missing costs are counted, not ranked.
  const withGp = selling.filter((p) => p.grossProfit.state === "value").sort((a, b) => (b.grossProfit.value ?? 0) - (a.grossProfit.value ?? 0));
  const moved = products.filter((p) => p.change.absolute !== null && !p.isNew);
  const channels = [...new Set(cur.map((r) => r.channel_scope))];
  return {
    // Where each part comes from and its dates: sales from the source that sent the rows shown (Plant Revenue Breakdown
    // for Succulents Box, the Etsy sales submission for P2S), profit from Gross Profit.
    salesSource: (await sourceRefs([...new Set(cur.map((r) => r.source_id))]))[0] ?? await sourceRef(PB_SOURCE_ID),
    vendorProfit: { covered: vp.covered, gaps: vp.gaps, note: vp.note, range: requested, salesRange: range, datesNote: profitDatesNote, withheld: unsupported.length > 0,
      salesSource: (await sourceRefs([...new Set(cur.map((r) => r.source_id))]))[0] ?? await sourceRef(PB_SOURCE_ID), profitSource: await sourceRef(GP_SOURCE_ID),
      scopeNote: vp.covered && channels.some((c) => c !== "channel:shopify_report")
        ? `Gross profit covers Shopify store sales only; revenue here also includes ${channels.filter((c) => c !== "channel:shopify_report").map((c) => c.replace(/^channel:/, "")).join(", ")}.` : null },
    period: range, requested, exact: !nearest, nearestNote: nearest?.note ?? null, comparison: cmp, scopeLabel: rankingScopeLabel(channels), channels,
    revenueLeaders: byRev.slice(0, 10), profitLeaders: withGp.slice(0, 10),
    growing: moved.filter((p) => (p.change.absolute ?? 0) > 0).sort((a, b) => (b.change.absolute ?? 0) - (a.change.absolute ?? 0)).slice(0, 10),
    declining: moved.filter((p) => (p.change.absolute ?? 0) < 0).sort((a, b) => (a.change.absolute ?? 0) - (b.change.absolute ?? 0)).slice(0, 10),
    newGaining: selling.filter((p) => p.isNew && (p.revenue ?? 0) > 0).sort((a, b) => (b.revenue ?? 0) - (a.revenue ?? 0)).slice(0, 10),
    vendors: vendorRows, products: [...byRev, ...products.filter((p) => p.dropped)],
    costCoverage: {
      products: selling.length,
      missingCost: selling.filter((p) => p.grossProfit.state === "missing").length,
      partialCost: selling.filter((p) => p.grossProfit.state === "incomplete").length,
    },
    categories: [...new Set(cur.map((r) => r.category).filter(Boolean))].sort(),
  };
}

export async function latestReports(limit = 6) {
  return query(`select r.id, r.kind, r.business_id, to_char(r.period_start,'YYYY-MM-DD') period_start, to_char(r.period_end,'YYYY-MM-DD') period_end, r.title,
                       (select max(revision) from report_revisions v where v.report_id = r.id and v.state = 'published') as published_revision,
                       (select max(published_at) from report_revisions v where v.report_id = r.id) as published_at
                  from reports r order by r.period_end desc limit $1`, [limit]);
}

export async function overview(range: DateRange, compare: ComparisonKind | null) {
  const today = todayIn(OPERATIONS_TZ);
  const businesses = [];
  for (const b of BUSINESSES) {
    const name = (await one<{ name: string }>("select name from businesses where id = $1", [b]))!.name;
    businesses.push({ id: b, name, metrics: await businessHeadline(b, range, compare) });
  }
  const sbChannels = [];
  for (const [ch, label] of Object.entries(trackedChannels())) sbChannels.push({ scope: `channel:${ch}`, label, ...(await channelFigures("sb", `channel:${ch}`, range)) });
  const sbTotal = await channelFigures("sb", "all", range);
  return {
    period: { ...range, label: formatRange(range) },
    comparison: compare ? comparisonPeriod(range, compare) : null,
    status: await sourceStatus(),
    businesses,
    sbChannels: totalWithBreakdown(sbTotal, sbChannels),
    trends: await trendsFor(range.end),
    advertising: await advertising(null, range),
    promotions: await promotionsSummary(null, today),
    work: await workSummary(null, today),
    products: await productsAndVendors("sb", range, compare),
    reports: await latestReports(),
    today,
  };
}

async function channelFigures(b: string, scope: string, range: DateRange) {
  const r = await compared(b, "revenue", scope, range, null), o = await compared(b, "orders", scope, range, null);
  return { revenue: r.value.state === "value" ? r.value.value : null, orders: o.value.state === "value" ? o.value.value : null };
}

export async function trendsFor(end: string, metrics?: Record<string, string[]>, scope = "all") {
  const out: any[] = [];
  for (const [b, keys] of Object.entries(metrics ?? TREND_METRICS)) for (const k of keys) {
    const t = await trend(b, k, scope, end);
    if (t.points.some((p) => p.value.state !== "missing")) out.push({ business: b, ...t });
  }
  return out;
}

export function registerDashboard(r: Router) {
  r.get("/overview", async ({ url }) => {
    const p = periodFromQuery(url);
    const range = p?.range ?? (await defaultRange());
    if (!range) return { empty: true, status: await sourceStatus(), message: "No performance data has been imported yet." };
    return overview(range, p ? p.compare : "previous_period");
  });
  r.get("/status", async () => sourceStatus());
  // All-time count from the Corporate Gifting app; takes no date range on purpose.
  r.get("/sample-signups", async () => corporateSampleSignups());
  // Current state from the Corporate Gifting app (not a period figure); takes no date range on purpose.
  r.get("/corporate-workflow", async () => corporateWorkflow());
  r.get("/metrics", async () => [...(await metricDefs()).values()]);
  r.get("/business/:id/:section", async ({ params, url }) => {
    const b = params.id;
    if (!BUSINESSES.includes(b as any)) throw notFound("Business");
    const p = periodFromQuery(url);
    const range = p?.range ?? (await defaultRange());
    const compare = p ? p.compare : "previous_period";
    const today = todayIn(OPERATIONS_TZ);
    const empty = { empty: true, message: "No data has been imported for this business yet." };
    switch (params.section) {
      case "summary":
        if (!range) return { ...empty, promotions: await promotionsSummary(b, today), work: await workSummary(b, today) };
        return { period: { ...range, label: formatRange(range) }, metrics: await businessHeadline(b, range, compare), trends: await trendsFor(range.end, { [b]: TREND_METRICS[b] }),
          advertising: await advertising(b, range), promotions: await promotionsSummary(b, today), work: await workSummary(b, today),
          products: b === "sb" ? await productsAndVendors(b, range, compare) : null };
      case "sales": case "vendors": case "products":
        if (!range) return empty;
        return { ...(await productsAndVendors(b, range, compare, {
          channel: url.searchParams.get("channel") || undefined, vendor: url.searchParams.get("vendor") || undefined, category: url.searchParams.get("category") || undefined })), periodLabel: formatRange(range) };
      case "advertising":
        if (!range) return empty;
        return { period: { ...range, label: formatRange(range) }, platforms: await advertising(b, range, url.searchParams.get("zero") === "1"),
          scorecard: b === "p2s" ? await scorecardAdTotals(b, range) : null };
      case "promotions":
        return { promotions: await promotionList(b), today };
      case "activities":
        return { work: await workSummary(b, today) };
      case "profitability": {
        if (!range) return empty;
        // Gross profit and its costs are reported by the Gross Profit app for the Shopify store, never as the business
        // total. Margin uses the revenue basis sent with that gross profit; business revenue is shown for context only.
        const keys = ["gross_profit", "gross_profit_revenue_basis", "margin", "product_cost", "shipping_cost"];
        const metrics = []; for (const k of keys) metrics.push(await compared(b, k, GP_SCOPE, range, compare));
        metrics.push(await compared(b, "revenue", "all", range, compare));
        return { period: { ...range, label: formatRange(range) }, metrics, scopeLabel: GP_SCOPE_LABEL,
          trends: await trendsFor(range.end, { [b]: ["gross_profit", "margin"] }, GP_SCOPE),
          products: await productsAndVendors(b, range, compare), source: await one("select * from source_connections where id = $1", [GP_SOURCE_ID]) };
      }
      case "corporate":
        return { source: await one("select * from source_connections where id = $1", [CG_SOURCE_ID]),
          metrics: range ? [await compared(b, "revenue", CG_SCOPE, range, compare), await compared(b, "orders", CG_SCOPE, range, compare), await compared(b, "units", CG_SCOPE, range, compare)] : [],
          note: "Corporate revenue may overlap other sales channels and is never added to business totals." };
      default: throw notFound("Section");
    }
  });
}

export async function promotionList(b: string | null) {
  return query(
    `select p.*, to_char(p.start_date,'YYYY-MM-DD') start_date, to_char(p.end_date,'YYYY-MM-DD') end_date, to_char(p.prep_deadline,'YYYY-MM-DD') prep_deadline,
            to_char(p.feature_date,'YYYY-MM-DD') feature_date,
            (select count(*) from tasks t where t.promotion_id = p.id and t.status <> 'cancelled')::int as task_count,
            (select count(*) from tasks t where t.promotion_id = p.id and t.status = 'done')::int as task_done,
            (select count(*) from review_items ri where ri.promotion_id = p.id and ri.resolved_at is null)::int as open_reviews,
            (select string_agg(distinct s.label, ', ') from promotion_source_links l join sheet_sources s on s.id = l.sheet_source_id where l.promotion_id = p.id) as sources
       from promotions p where ($1::text is null or p.business_id = $1) order by p.start_date nulls last, p.title`, [b]);
}
