// Background sync jobs (spreadsheets and the reporting pulls: Plant Revenue Breakdown, Gross Profit, Corporate Gifting, Task Tracker).
//
// Netlify stops scheduled functions after 30 seconds, and a spreadsheet read may take up to the reader's deadline.
// So the scheduled function and "Refresh from spreadsheet" only queue a job and start the background function
// (netlify/functions/sheet-sync-background.ts, up to 15 minutes), which runs the sync.
//
// - Authenticated: the start request is signed with a key derived from SESSION_SECRET (HMAC-SHA256 over the
//   timestamp and body) and must be recent. A job runs only if it is still queued, so a replayed request does nothing.
// - No overlap: a unique index allows one queued or running job per spreadsheet (and one pull). A second request
//   while one is active reports "already running". A job whose lease has passed is marked abandoned first.
// - Last good data is kept: a failed or stopped job never changes promotions or figures (see runSheetSync).
import { createHmac, timingSafeEqual } from "node:crypto";
import { one, query, tx } from "./db";
import { HttpError } from "./http";
import { runSheetSync, dueSources } from "./sheetSync";
import { pullPlantBreakdown, plantBreakdownConfigured, PB_SOURCE_ID } from "./adapters/plantBreakdown";
import { pullGrossProfit, grossProfitConfigured, GP_SOURCE_ID } from "./adapters/grossProfit";
import { pullCorporateGifting, corporateGiftingConfigured, corporateGiftingHeld, CG_SOURCE_ID } from "./adapters/corporateGifting";
import { pullTaskTracker, taskTrackerConfigured, TT_SOURCE_ID } from "./adapters/taskTracker";
import { syncCorporateTasks } from "./corporateTasks";
import { linkIntakeTasks } from "./intakeLinks";
import { logServerError, redact } from "./redact";
import { checkWeeklyReports, weeklyCheckNeeded, weeklyRetryNeeded } from "./weeklyReport";

export const JOB_LIMITS = {
  leaseMinutes: 16,            // background functions stop after 15 minutes
  signatureMaxAgeMs: 5 * 60_000,
  dispatchTimeoutMs: 8_000,
};
export const BACKGROUND_PATH = "/.netlify/functions/sheet-sync-background";
const SIG_HEADER = "x-mkd-job-signature";
const TS_HEADER = "x-mkd-job-timestamp";

export type PullKind = "plant_breakdown" | "gross_profit" | "corporate_gifting" | "task_tracker";
/** Reporting pulls from the team's other apps (read-only APIs, each with its own credential). */
export const PULLS: Record<PullKind, { sourceId: string; label: string; configured: () => boolean; held?: () => string | null; run: (actor: string) => Promise<any> }> = {
  plant_breakdown: { sourceId: PB_SOURCE_ID, label: "Plant Revenue Breakdown", configured: plantBreakdownConfigured, run: (a) => pullPlantBreakdown(a) },
  gross_profit: { sourceId: GP_SOURCE_ID, label: "Gross Profit", configured: grossProfitConfigured, run: (a) => pullGrossProfit(a) },
  corporate_gifting: { sourceId: CG_SOURCE_ID, label: "Corporate Gifting", configured: corporateGiftingConfigured, held: corporateGiftingHeld, run: (a) => pullCorporateGifting(a) },
  // The hourly Task Tracker pull also reads Corporate Gifts task requests and reports delivery back (its own errors are
  // logged and never change the Task Tracker pull's result).
  task_tracker: { sourceId: TT_SOURCE_ID, label: "Task Tracker", configured: taskTrackerConfigured, run: async (a) => {
    const r = await pullTaskTracker(a);
    await syncCorporateTasks().catch(() => {});
    // Waiting review items and Corporate Gifts drafts whose Slack request Task Tracker's Slack intake already turned into
    // a task are linked to it (never sent again). Errors never change the pull's result.
    await linkIntakeTasks().catch(() => {});
    return r;
  } },
};
export const pullKindForSource = (sourceId: string) => (Object.entries(PULLS).find(([, p]) => p.sourceId === sourceId)?.[0] ?? null) as PullKind | null;

type Job = { id: string; kind: "sheet" | PullKind | "weekly_report"; sheet_source_id: string | null; trigger: "schedule" | "manual"; actor: string };
export type EnqueueResult = { outcome: "queued"; job_id: string } | { outcome: "already_running"; job_id: string | null } | { outcome: "failed"; job_id: string; error: string };

function jobKey() {
  const s = process.env.SESSION_SECRET;
  if (!s || s.length < 32) throw new HttpError(500, "misconfigured", "SESSION_SECRET is not configured (min 32 chars).");
  return createHmac("sha256", s).update("mkd-sync-job-v1").digest();
}
export function signJob(body: string, ts: string) {
  return createHmac("sha256", jobKey()).update(`${ts}.${body}`).digest("hex");
}
export function verifyJobRequest(body: string, ts: string | null, sig: string | null, now = Date.now()) {
  if (!ts || !sig || !/^\d{10,16}$/.test(ts) || !/^[0-9a-f]{64}$/.test(sig)) return false;
  if (Math.abs(now - Number(ts)) > JOB_LIMITS.signatureMaxAgeMs) return false;
  const want = Buffer.from(signJob(body, ts), "hex");
  const got = Buffer.from(sig, "hex");
  return want.length === got.length && timingSafeEqual(want, got);
}

// Starts the background function for one job. Replaced in tests.
type Dispatcher = (jobId: string) => Promise<void>;
const defaultDispatcher: Dispatcher = async (jobId) => {
  const base = (process.env.URL || process.env.APP_BASE_URL || "").replace(/\/$/, "");
  if (!/^https:\/\//.test(base)) throw new Error("No https site address (URL or APP_BASE_URL) to start the background sync.");
  const body = JSON.stringify({ job_id: jobId });
  const ts = String(Date.now());
  const r = await fetch(`${base}${BACKGROUND_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", [TS_HEADER]: ts, [SIG_HEADER]: signJob(body, ts) },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(JOB_LIMITS.dispatchTimeoutMs),
  });
  await r.body?.cancel().catch(() => {});
  if (r.status !== 202 && !r.ok) throw new Error(`Background sync did not start (HTTP ${r.status}).`);
};
let dispatcher: Dispatcher = defaultDispatcher;
export function _setDispatcherForTests(d: Dispatcher | null) { dispatcher = d ?? defaultDispatcher; }
export const jobHeaders = { SIG_HEADER, TS_HEADER };

async function abandonExpired(kind: Job["kind"], sourceId: string | null) {
  await query(
    `update sync_jobs set status = 'abandoned', finished_at = now(), error = 'The background sync stopped before finishing. Previous data is unchanged.'
      where kind = $1 and sheet_source_id is not distinct from $2::uuid and status in ('queued','running') and lease_until < now()`, [kind, sourceId]);
}

async function enqueue(kind: Job["kind"], sourceId: string | null, trigger: Job["trigger"], actor: string): Promise<EnqueueResult> {
  await abandonExpired(kind, sourceId);
  const row = await one<{ id: string }>(
    `insert into sync_jobs (kind, sheet_source_id, trigger, actor, lease_until) values ($1,$2,$3,$4, now() + make_interval(mins => $5))
     on conflict do nothing returning id`, [kind, sourceId, trigger, actor, JOB_LIMITS.leaseMinutes]);
  if (!row) {
    const active = await one<{ id: string }>(`select id from sync_jobs where kind = $1 and sheet_source_id is not distinct from $2::uuid and status in ('queued','running')`, [kind, sourceId]);
    return { outcome: "already_running", job_id: active?.id ?? null };
  }
  try {
    await dispatcher(row.id);
    return { outcome: "queued", job_id: row.id };
  } catch (e) {
    logServerError("sync-dispatch", e);
    const error = "The background sync could not be started. Previous data is unchanged. Try again.";
    await query("update sync_jobs set status = 'failed', finished_at = now(), error = $2 where id = $1 and status = 'queued'", [row.id, error]);
    return { outcome: "failed", job_id: row.id, error };
  }
}

/** "Refresh from spreadsheet": queue one spreadsheet. */
export async function enqueueSheetSync(sourceId: string, trigger: Job["trigger"], actor: string) {
  const src = await one("select id from sheet_sources where id = $1 and active", [sourceId]);
  if (!src) throw new HttpError(404, "not_found", "Spreadsheet source not found or inactive.");
  return enqueue("sheet", sourceId, trigger, actor);
}

/**
 * Weekly report check (server/weeklyReport.ts): queued after accepted imports and by "Check now". One queued or
 * running check at a time, so imports arriving close together share one check. `force` compiles the due week even
 * with weekly figures missing (only from the explicit request).
 */
export async function enqueueWeeklyReport(trigger: Job["trigger"], actor: string, force = false) {
  return enqueue("weekly_report", null, trigger, force ? `${actor}|force` : actor);
}
/** After an import: queue a check only when it can matter (new accepted import, or a delivery to retry). */
export async function requestWeeklyReportCheck(actor = "import") {
  try { if (await weeklyCheckNeeded()) return await enqueueWeeklyReport("schedule", actor); }
  catch (e) { logServerError("weekly-report-request", e); }
  return null;
}
async function retryWeeklyReportCheck() {
  try { if (await weeklyRetryNeeded()) return await enqueueWeeklyReport("schedule", "retry"); }
  catch (e) { logServerError("weekly-report-retry", e); }
  return null;
}

/** Scheduled function: queue every due spreadsheet (and the hourly pull). Does no reading itself. */
export async function enqueueScheduled(now = new Date()) {
  const work: Promise<EnqueueResult>[] = (await dueSources()).map((s) => enqueue("sheet", s.id, "schedule", "schedule"));
  // Retry only: a weekly report check that failed, or an import whose check never ran (e.g. the start failed), is
  // queued again here. Nothing is compiled when nothing changed.
  const lastWeekly = await one<{ status: string; finished_at: string | null }>("select status, finished_at from sync_jobs where kind = 'weekly_report' order by queued_at desc limit 1");
  if (!lastWeekly || ["failed", "abandoned", "succeeded", "partial"].includes(lastWeekly.status)) work.push(retryWeeklyReportCheck() as any);
  // Each configured reporting pull once an hour.
  if (now.getUTCMinutes() < 15) for (const [kind, p] of Object.entries(PULLS) as [PullKind, (typeof PULLS)[PullKind]][]) if (p.configured()) work.push(enqueue(kind, null, "schedule", "schedule"));
  return Promise.all(work);
}

/** "Refresh now" for a reporting pull (Settings → Data sources). */
export async function enqueuePull(kind: PullKind, trigger: Job["trigger"], actor: string) {
  if (!PULLS[kind].configured()) throw new HttpError(409, "not_configured", `${PULLS[kind].label} is not configured on the server.`);
  return enqueue(kind, null, trigger, actor);
}

/**
 * Runs one pull and classifies it honestly. Succeeded: every record accepted or unchanged and paging finished.
 * Partial: some records imported, but others were rejected or failed, or paging did not finish. Failed: nothing
 * could be imported, or the source could not be read. Partial and failed mark the source failing with the reason;
 * previous data is always kept.
 */
async function runPull(kind: PullKind, actor: string) {
  const p = PULLS[kind];
  const fail = async (msg: string) => {
    await query("update source_connections set status = 'failing', last_failure_at = now(), last_error = $2, updated_at = now() where id = $1", [p.sourceId, redact(msg, 500)]).catch(() => {});
  };
  let r: any;
  try {
    r = await p.run(actor);
  } catch (e) {
    // Thrown only before any record was applied (e.g. the report list could not be read).
    const msg = `${e instanceof HttpError ? e.message.replace(/\.$/, "") : `${p.label} could not be read`}. Previous data is unchanged`;
    if (!(e instanceof HttpError)) logServerError(`pull-${kind}`, e);
    await fail(msg);
    return { outcome: "failed", error: msg };
  }
  if (r?.outcome === "not_configured") return { ...r, outcome: "failed", error: `${p.label} is not configured.` };
  const results: any[] = r?.results ?? [];
  const bad = results.filter((x) => x.outcome === "rejected" || x.outcome === "failed");
  const good = results.filter((x) => x.outcome === "accepted" || x.outcome === "unchanged");
  // Saved, but with some of its records rejected by validation (now, or when that same revision was stored).
  const incomplete = good.filter((x) => (Array.isArray(x.rejected) && x.rejected.length > 0) || Number(x.stored_with_rejected) > 0);
  const problems: string[] = [...(r?.problems ?? [])];
  if (bad.length) problems.push(`${bad.length} record(s) not imported (${[...new Set(bad.map((x) => x.outcome))].join(", ")}); see Recent imports`);
  if (incomplete.length) problems.push(`${incomplete.length} record(s) saved with some of their rows rejected; see Recent imports`);
  if (!problems.length) {
    await query("update source_connections set status = 'ok', last_success_at = now(), last_error = null, updated_at = now() where id = $1", [p.sourceId]);
    return { ...r, outcome: "succeeded" };
  }
  const saved = good.length;
  const error = `${problems.join("; ")}. ${saved ? `${saved} record(s) were saved or already current and are kept; reading again is safe` : "Previous data is unchanged"}`;
  await fail(error);
  return { ...r, outcome: saved ? "partial" : "failed", error };
}

/** Background function: runs one job if it is still queued and its lease is valid. */
export async function runJob(jobId: string) {
  const job = await tx(async (c) => {
    const r = await c.query<Job>(
      `update sync_jobs set status = 'running', started_at = now(), lease_until = now() + make_interval(mins => $2)
        where id = $1 and status = 'queued' and lease_until > now() returning id, kind, sheet_source_id, trigger, actor`, [jobId, JOB_LIMITS.leaseMinutes]);
    return r.rows[0] ?? null;
  });
  if (!job) return { ran: false as const };
  try {
    const result: any = job.kind === "sheet" ? await runSheetSync(job.sheet_source_id!, job.trigger, job.actor)
      : job.kind === "weekly_report" ? await checkWeeklyReports({ force: job.actor.endsWith("|force") })
      : await runPull(job.kind, job.actor);
    // A partial result (some records not imported, or paging not finished) is recorded as partial, not success.
    const status = result?.outcome === "failed" ? "failed" : result?.outcome === "partial" ? "partial" : "succeeded";
    await query("update sync_jobs set status = $2, finished_at = now(), result = $3, error = $4 where id = $1 and status = 'running'",
      [job.id, status, JSON.stringify(result ?? null), status !== "succeeded" ? redact(String(result?.error ?? (status === "partial" ? "Finished with problems." : "Sync failed.")), 500) : null]);
    // New figures may complete or correct a weekly report: queue one check (shared by imports close together).
    if (job.kind !== "weekly_report" && status !== "failed") await requestWeeklyReportCheck(`after ${job.kind}`);
    return { ran: true as const, result };
  } catch (e) {
    logServerError("sync-job", e);
    const msg = e instanceof HttpError ? e.message : "The sync failed. Previous data is unchanged.";
    await query("update sync_jobs set status = 'failed', finished_at = now(), error = $2 where id = $1 and status = 'running'", [job.id, redact(msg, 500)]);
    return { ran: true as const, result: { outcome: "failed", error: msg } };
  }
}

export async function getJob(jobId: string) {
  return one(`select j.id, j.kind, j.status, j.trigger, j.queued_at, j.started_at, j.finished_at, j.result, j.error, s.label
                from sync_jobs j left join sheet_sources s on s.id = j.sheet_source_id where j.id = $1`, [jobId]);
}
export async function activeJobs() {
  return query(`select id, kind, sheet_source_id, status, queued_at, started_at from sync_jobs where status in ('queued','running') and lease_until > now()`);
}
