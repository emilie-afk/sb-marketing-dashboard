// Automatic weekly report (all businesses, Saturday–Friday weeks, Vietnam time).
//
// When: a week's report is due from the Tuesday after it (dueReportWeek). It is compiled once the dashboard's weekly
// figures for that week are in (missingWeeklyFigures is empty), i.e. after the weekly data refresh has delivered them.
// The check runs as a background job after accepted imports (and on an explicit "Check now"), never on a timer of its
// own; a failed job is retried by the existing scheduler until it succeeds.
//
// What: the same snapshot as a report made on the Reports page (buildSnapshot): same figures, scope, periods, timezone
// and comparisons. Stored as an ordinary report with origin 'automatic', revision 1 published straight away.
// Corrections: when a later import or gift-sales change (report_source_changes) changes an automatic week's figures (compared by fingerprint, read times
// excluded), a correction revision is added; earlier revisions stay. Repeat checks with unchanged data write nothing.
//
// Delivery: each new automatic revision is announced to the Command Center (signed POST, COMMAND_CENTER_REPORT_HOOK_URL
// and COMMAND_CENTER_REPORT_HOOK_SECRET); the Command Center then reads it through the read-only API with its own
// token. A failed delivery is retried with the job. Manual reports are never touched. AUTO_WEEKLY_REPORT=off stops it.
import { createHash, createHmac } from "node:crypto";
import { one, query, tx } from "./db";
import { audit } from "./audit";
import { addDays, comparisonPeriod, formatRange, todayIn, OPERATIONS_TZ, dueReportWeek, DateRange } from "../shared/dates";
import { buildSnapshot } from "./routes/reports";
import { missingWeeklyFigures } from "./routes/dashboard";
import { logServerError, redact } from "./redact";

export const AUTO_REPORT_ACTOR = "automatic weekly report";
/** Recent automatic weeks re-checked after any change; older weeks only when a change covers them (see the check). */
const CORRECTION_WEEKS = 8;
const COMPARISONS = ["previous_period", "same_dates_last_month", "same_dates_last_year"] as const;

export const autoReportsOff = () => (process.env.AUTO_WEEKLY_REPORT ?? "").trim().toLowerCase() === "off";

// ---------------------------------------------------------------- fingerprint
// Read times and live status that change without any change to the week's figures are left out, so a repeat check
// with the same data matches. The Corporate Gifting workflow is current state (not a period figure) and is left out.
const VOLATILE = new Set(["generated_on", "updatedAt", "as_of", "at", "read_at", "statusObservedAt", "corporate", "sources"]);
function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).filter((k) => !VOLATILE.has(k)).sort().map((k) => [k, stable((v as any)[k])]));
  return v;
}
// Hashed as stored (JSON round trip), so a revision read back from the database gives the same fingerprint.
export const fingerprintOf = (content: unknown) => createHash("sha256").update(JSON.stringify(stable(JSON.parse(JSON.stringify(content))))).digest("hex");

// ---------------------------------------------------------------- compile one week
/** Import runs behind the week's figures and their comparison periods (all businesses). */
async function sourceRuns(week: DateRange, snapshotRuns: string[]) {
  const ranges = [week, ...COMPARISONS.map((k) => comparisonPeriod(week, k))];
  const ids = new Set(snapshotRuns);
  for (const r of ranges) {
    const rows = await query<{ id: string }>(
      `select distinct import_run_id id from observations where status = 'active' and period_end >= $1 and period_start <= $2
       union select distinct p.import_run_id from campaign_performance p where p.status = 'active' and p.period_end >= $1 and p.period_start <= $2`, [r.start, r.end]);
    rows.forEach((x) => ids.add(x.id));
  }
  return [...ids];
}
async function sourceUpdates() {
  return query<{ id: string; label: string; updated_at: string | null }>(
    `select s.id, s.label, coalesce((select max(collected_at) from import_runs r where r.source_id = s.id and r.outcome = 'accepted'),
                                    case when s.id = 'shopify.gift_sales' then (select max(collected_at) from gift_sales_batches where status = 'accepted') end) as updated_at
       from source_connections s order by s.label`);
}

type Compiled = { content: any; runs: string[]; fingerprint: string; completeness: any };
async function compile(week: DateRange, missing: string[]): Promise<Compiled> {
  const snap = await buildSnapshot(null, week.start, week.end);
  const runs = await sourceRuns(week, snap.runs);
  const completeness = { missing_weekly_figures: missing, complete: missing.length === 0, source_updates: await sourceUpdates() };
  return { content: snap.content, runs, fingerprint: fingerprintOf(snap.content), completeness };
}

const lockWeek = (c: any, week: DateRange) => c.query("select pg_advisory_xact_lock(hashtext($1))", [`weekly-report:${week.start}:${week.end}`]);

/** Revision 1 for a due week, unless one exists. Returns the new revision id, or null. */
async function createWeek(week: DateRange, data: Compiled) {
  return tx(async (c) => {
    await lockWeek(c, week);
    const existing = await c.query("select 1 from reports where origin = 'automatic' and kind = 'weekly' and period_start = $1 and period_end = $2", [week.start, week.end]);
    if (existing.rows.length) return null;
    const rep = (await c.query(
      `insert into reports (kind, business_id, period_start, period_end, title, created_by, origin) values ('weekly', null, $1, $2, $3, $4, 'automatic') returning id`,
      [week.start, week.end, `Weekly report, ${formatRange(week)}`, AUTO_REPORT_ACTOR])).rows[0];
    const rev = (await c.query(
      `insert into report_revisions (report_id, revision, state, content, source_runs, created_by, published_at, fingerprint, completeness)
       values ($1, 1, 'published', $2, $3, $4, now(), $5, $6) returning id`,
      [rep.id, JSON.stringify(data.content), data.runs, AUTO_REPORT_ACTOR, data.fingerprint, JSON.stringify(data.completeness)])).rows[0];
    await c.query("insert into report_deliveries (revision_id) values ($1)", [rev.id]);
    return { reportId: rep.id as string, revisionId: rev.id as string, revision: 1 };
  });
}

/** A correction revision when the figures changed. Compared under the week's lock, so overlapping checks never add two. */
async function correctWeek(reportId: string, week: DateRange, data: Compiled) {
  return tx(async (c) => {
    await lockWeek(c, week);
    const last = (await c.query("select revision, fingerprint, content from report_revisions where report_id = $1 and state = 'published' order by revision desc limit 1", [reportId])).rows[0];
    if (!last || last.fingerprint === data.fingerprint) return null;
    // Say when the change is a new automatic gift classification rather than new sales data.
    const before = last.content?.gift_sales?.classification?.label ?? null, after = data.content?.gift_sales?.classification?.label ?? null;
    const note = before !== after && after ? `Source data for this week changed after it was compiled. Gift products: ${after}.` : "Source data for this week changed after it was compiled.";
    const next = last.revision + 1;
    const rev = (await c.query(
      `insert into report_revisions (report_id, revision, state, content, source_runs, corrects_revision, correction_note, created_by, published_at, fingerprint, completeness)
       values ($1, $2, 'published', $3, $4, $5, $6, $7, now(), $8, $9) returning id`,
      [reportId, next, JSON.stringify(data.content), data.runs, last.revision, note, AUTO_REPORT_ACTOR, data.fingerprint, JSON.stringify(data.completeness)])).rows[0];
    await c.query("insert into report_deliveries (revision_id) values ($1)", [rev.id]);
    return { reportId, revisionId: rev.id as string, revision: next };
  });
}

// ---------------------------------------------------------------- delivery to the Command Center
export function hookSignature(secret: string, ts: string, reportId: string, revision: number) {
  return createHmac("sha256", secret).update(`${ts}.${reportId}.${revision}`).digest("hex");
}
type Poster = (url: string, init: RequestInit) => Promise<Response>;
let poster: Poster = (url, init) => fetch(url, init);
export function _setPosterForTests(p: Poster | null) { poster = p ?? ((url, init) => fetch(url, init)); }

/** Announces every automatic revision not yet delivered (oldest first). Returns counts. */
function hookConfig() {
  return { url: (process.env.COMMAND_CENTER_REPORT_HOOK_URL ?? "").trim(), secret: (process.env.COMMAND_CENTER_REPORT_HOOK_SECRET ?? "").trim() };
}
/** Both hook settings present and valid. Deliveries held as not_configured are sent once this is true. */
export function deliveryConfigured() {
  const { url, secret } = hookConfig();
  return /^https:\/\//.test(url) && secret.length >= 32;
}
/** Statuses that still need sending: not_configured counts only once the settings are valid. */
const waitingStatuses = () => (deliveryConfigured() ? ["pending", "failed", "not_configured"] : ["pending", "failed"]);

export async function deliverPending() {
  const { url, secret } = hookConfig();
  const pending = await query<{ revision_id: string; report_id: string; revision: number }>(
    `select d.revision_id, v.report_id, v.revision from report_deliveries d join report_revisions v on v.id = d.revision_id
      where d.status in ('pending', 'not_configured') or (d.status = 'failed' and d.attempts < $1) order by v.published_at, v.revision`, [MAX_DELIVERY_ATTEMPTS]);
  const out = { delivered: 0, failed: 0, not_configured: 0 };
  for (const p of pending) {
    if (!deliveryConfigured()) {
      await query("update report_deliveries set status = 'not_configured', last_attempt_at = now(), last_error = 'Command Center delivery is not configured.' where revision_id = $1", [p.revision_id]);
      out.not_configured++; continue;
    }
    const ts = String(Date.now());
    let error: string | null = null;
    try {
      const r = await poster(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
        headers: { "content-type": "application/json", "x-mkd-report-ts": ts, "x-mkd-report-signature": hookSignature(secret, ts, p.report_id, p.revision) },
        body: JSON.stringify({ report_id: p.report_id, revision: p.revision }) });
      await r.body?.cancel().catch(() => {});
      if (!r.ok) error = `The Command Center answered HTTP ${r.status}.`;
    } catch (e) {
      error = "The Command Center could not be reached.";
      logServerError("report-delivery", e);
    }
    await query(`update report_deliveries set status = $2, attempts = attempts + 1, last_attempt_at = now(), delivered_at = case when $2 = 'delivered' then now() else delivered_at end, last_error = $3 where revision_id = $1`,
      [p.revision_id, error ? "failed" : "delivered", error ? redact(error, 300) : null]);
    if (error) out.failed++; else out.delivered++;
  }
  return out;
}

// ---------------------------------------------------------------- the check
export type CheckResult = { outcome: "off" } | {
  outcome: "checked"; due: { start: string; end: string; label: string; missing: string[] };
  created: { week: string; revision: number } | null; waiting: boolean; corrections: { week: string; revision: number }[];
  unchanged: number; delivery: { delivered: number; failed: number; not_configured: number };
};

/**
 * One check: compile the due week when its weekly figures are in (or when `force` is set by an explicit request),
 * add correction revisions for automatic weeks whose figures changed, then deliver anything not yet delivered.
 */
export async function checkWeeklyReports(opts: { force?: boolean; now?: Date } = {}): Promise<CheckResult> {
  if (autoReportsOff()) return { outcome: "off" };
  const today = todayIn(OPERATIONS_TZ, opts.now);
  const due = dueReportWeek(today);
  // Gift sales keep their own tables; report_source_changes lists their changes beside accepted imports.
  await (await import("./giftSales/store")).ensureClassificationRevision().catch((e) => logServerError("gift-sales-classification", e));
  const newestImport = (await one<{ t: string | null }>("select max(at) t from report_source_changes"))?.t ?? null;
  try {
    const { missing } = await missingWeeklyFigures(today);
    let created: { week: string; revision: number } | null = null, waiting = false;
    const have = await one("select id from reports where origin = 'automatic' and kind = 'weekly' and period_start = $1 and period_end = $2", [due.start, due.end]);
    if (!have) {
      if (missing.length && !opts.force) waiting = true;
      else {
        const r = await createWeek(due, await compile(due, missing));
        if (r) { created = { week: formatRange(due), revision: 1 }; await audit(AUTO_REPORT_ACTOR, "report.publish", "report", r.reportId, { revision: 1, automatic: true, missing, forced: !!opts.force && missing.length > 0 }); }
      }
    }
    // Corrections: every automatic week whose figures a change since its latest revision can affect. Recent weeks are
    // re-checked after any change (as before); older weeks when a change covers the week or one of its comparison
    // periods (gift-sales corrections and classification revisions carry the days they affect, imports their period).
    const corrections: { week: string; revision: number }[] = [];
    let unchanged = 0;
    const recentFrom = addDays(due.end, -7 * CORRECTION_WEEKS);
    const all = await query<{ id: string; s: string; e: string; last: string | null }>(
      `select r.id, to_char(r.period_start,'YYYY-MM-DD') s, to_char(r.period_end,'YYYY-MM-DD') e,
              (select max(v.created_at) from report_revisions v where v.report_id = r.id and v.state = 'published') last
         from reports r where r.origin = 'automatic' and r.kind = 'weekly' order by r.period_end`);
    const oldest = all.reduce<string | null>((a, w) => (!w.last ? a : !a || w.last < a ? w.last : a), null);
    const changes = oldest ? await query<{ at: string; f: string | null; t: string | null }>(
      "select at, to_char(from_day,'YYYY-MM-DD') f, to_char(to_day,'YYYY-MM-DD') t from report_source_changes where at > $1", [oldest]) : [];
    const weeks = all.filter((w) => {
      const since = changes.filter((c) => !w.last || new Date(c.at) > new Date(w.last));
      if (!since.length) return false;
      if (w.e >= recentFrom) return true;
      const ranges = [{ start: w.s, end: w.e }, ...COMPARISONS.map((k) => comparisonPeriod({ start: w.s, end: w.e }, k))];
      return since.some((c) => c.f && c.t && ranges.some((r) => c.f! <= r.end && c.t! >= r.start));
    });
    for (const w of weeks) {
      const week = { start: w.s, end: w.e };
      const stillMissing = w.s === due.start && w.e === due.end ? missing : (await missingWeeklyFigures(addDays(w.e, 4))).missing;
      const r = await correctWeek(w.id, week, await compile(week, stillMissing));
      if (r) { corrections.push({ week: formatRange(week), revision: r.revision }); await audit(AUTO_REPORT_ACTOR, "report.publish", "report", w.id, { revision: r.revision, automatic: true, correction: true }); }
      else unchanged++;
    }
    const delivery = await deliverPending();
    const outcome = created ? "compiled" : corrections.length ? "corrected" : waiting ? "waiting for weekly figures" : "up to date";
    await query("update weekly_report_state set last_import_seen = $1, last_checked_at = now(), last_outcome = $2, last_error = $3 where id = 1",
      [newestImport, outcome, delivery.failed ? "Delivery to the Command Center failed; it is retried." : null]);
    return { outcome: "checked", due: { ...due, label: formatRange(due), missing }, created, waiting, corrections, unchanged, delivery };
  } catch (e) {
    await query("update weekly_report_state set last_checked_at = now(), last_outcome = 'failed', last_error = $1 where id = 1", [redact(e instanceof Error ? e.message : String(e), 300)]).catch(() => {});
    throw e;
  }
}

/** Whether a check is worth queueing: new accepted imports since the last successful check, or undelivered revisions. */
export async function weeklyCheckNeeded() {
  if (autoReportsOff()) return false;
  const s = await one<{ last_import_seen: string | null; last_outcome: string | null }>("select last_import_seen, last_outcome from weekly_report_state where id = 1");
  if (s?.last_outcome === "failed") return true;
  const newer = await one("select 1 from report_source_changes where ($1::timestamptz is null or at > $1) limit 1", [s?.last_import_seen ?? null]);
  if (newer) return true;
  return !!(await one("select 1 from report_deliveries where status = any($1) limit 1", [waitingStatuses()]));
}

/** Retry only (the 15-minute schedule): a failed check, a delivery still to make (up to 48 tries, about 12 hours), or an
 *  import accepted more than 10 minutes ago whose own check never ran. Never compiles on a timer when nothing changed. */
export const MAX_DELIVERY_ATTEMPTS = 48;
export async function weeklyRetryNeeded() {
  if (autoReportsOff()) return false;
  const s = await one<{ last_import_seen: string | null; last_outcome: string | null }>("select last_import_seen, last_outcome from weekly_report_state where id = 1");
  if (s?.last_outcome === "failed") return true;
  // A delivery held as not_configured was never sent (no attempt counted); the next scheduled tick after the
  // settings become valid picks it up.
  if (await one("select 1 from report_deliveries where status = any($1) and (status <> 'failed' or attempts < $2) limit 1", [waitingStatuses(), MAX_DELIVERY_ATTEMPTS])) return true;
  if (!s?.last_import_seen) return false;
  return !!(await one("select 1 from report_source_changes where at > $1 and at < now() - interval '10 minutes' limit 1", [s.last_import_seen]));
}

/** Status for the Reports page. */
export async function weeklyReportStatus() {
  const today = todayIn(OPERATIONS_TZ);
  const due = dueReportWeek(today);
  const state = await one("select last_checked_at, last_outcome, last_error from weekly_report_state where id = 1");
  const latest = await one(
    `select r.id, r.title, to_char(r.period_start,'YYYY-MM-DD') period_start, to_char(r.period_end,'YYYY-MM-DD') period_end,
            v.revision, v.published_at, v.completeness, d.status delivery, d.last_error delivery_error, d.delivered_at
       from reports r join report_revisions v on v.report_id = r.id and v.state = 'published'
       left join report_deliveries d on d.revision_id = v.id
      where r.origin = 'automatic' order by r.period_end desc, v.revision desc limit 1`);
  return { enabled: !autoReportsOff(), due: { ...due, label: formatRange(due) }, missing: (await missingWeeklyFigures(today)).missing, state, latest };
}
