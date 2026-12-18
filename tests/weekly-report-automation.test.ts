// Automatic weekly report, end to end on synthetic data: imports queue one check, the due week is compiled once its
// weekly figures are in, delivered to the Command Center hook, corrected (never overwritten) when its data changes,
// and exposed through the read-only API with its completeness. Manual reports and drafts are left alone.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { freshDb, call, q, closePool, app } from "./helpers";
import { envelope, scorecardLayout } from "./fixtures/synthetic";
import { _setDispatcherForTests, runJob, enqueueScheduled, enqueueWeeklyReport } from "../server/syncJobs";
import { _setPosterForTests, checkWeeklyReports, fingerprintOf, hookSignature, weeklyReportStatus, AUTO_REPORT_ACTOR } from "../server/weeklyReport";

const wk = { start: "2030-11-02", end: "2030-11-08" };          // due from Tuesday Nov 12, 2030 (Vietnam)
const TOKEN = "synthetic-readonly-token-bbbbbbbbbbbbbbbbbbbb";
const SECRET = "synthetic-hook-secret-synthetic-hook-secret";
let post: (b: any) => Promise<any>;
const queued: string[] = [];
const delivered: { body: any; ok: boolean }[] = [];
let hookStatus = 200;
const ro = async (path: string) => {
  const r = await app(new Request(`http://localhost/api/readonly/v1${path}`, { headers: { authorization: `Bearer ${TOKEN}` } }));
  return { status: r.status, body: (await r.json()) as any };
};
/** Runs every queued job (as the background function would). */
const drain = async () => { const out: any[] = []; while (queued.length) out.push((await runJob(queued.shift()!)).result); return out; };
const autoRevisions = async () => q(`select v.revision, v.corrects_revision, v.fingerprint, v.content from report_revisions v join reports r on r.id = v.report_id
                                      where r.origin = 'automatic' order by v.revision`);

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-11-12T05:00:00Z"));
  process.env.TRACKED_CHANNELS = "online_store:Online store,amazon:Marketplace A";
  process.env.SCORECARD_LAYOUT = JSON.stringify(scorecardLayout);
  await freshDb();
  Object.assign(process.env, { READONLY_API_ENABLED: "true", READONLY_API_TOKEN: TOKEN,
    COMMAND_CENTER_REPORT_HOOK_URL: "https://command-center.example.test/api/marketing/report-hook", COMMAND_CENTER_REPORT_HOOK_SECRET: SECRET });
  _setDispatcherForTests(async (id) => { queued.push(id); });
  _setPosterForTests(async (_url, init) => {
    const h = new Headers(init.headers); const body = JSON.parse(String(init.body));
    const ok = h.get("x-mkd-report-signature") === hookSignature(SECRET, h.get("x-mkd-report-ts")!, body.report_id, body.revision);
    delivered.push({ body, ok });
    return new Response(null, { status: hookStatus });
  });
  const token = (await call("admin", "POST", "/settings/automation-clients", { label: "Weekly", sources: ["weekly_report"], businesses: ["sb", "p2s"] })).body.token as string;
  post = (b: any) => call(null, "POST", "/submissions", b, { authorization: `Bearer ${token}` });
});
afterAll(async () => {
  vi.useRealTimers(); _setDispatcherForTests(null); _setPosterForTests(null);
  for (const k of ["READONLY_API_ENABLED", "READONLY_API_TOKEN", "COMMAND_CENTER_REPORT_HOOK_URL", "COMMAND_CENTER_REPORT_HOOK_SECRET", "AUTO_WEEKLY_REPORT"]) delete process.env[k];
  await closePool();
});

describe("automatic weekly report", () => {
  it("waits while the week's weekly figures are missing", async () => {
    expect((await post({ ...envelope("w-sb-1", "sb", wk), records: { observations: [{ metric: "revenue", value: 1200 }, { metric: "orders", value: 30 }] } })).status).toBe(201);
    expect(queued).toHaveLength(1);                                       // the accepted import queued one check
    const [r] = await drain();
    expect(r).toMatchObject({ outcome: "checked", waiting: true, created: null });
    expect(r.due.missing.length).toBeGreaterThan(0);
    expect(await autoRevisions()).toHaveLength(0);
  });

  it("compiles once the weekly data refresh has delivered the week, and delivers it to the Command Center", async () => {
    await post({ ...envelope("w-sb-2", "sb", wk), records: { observations: [{ metric: "ad_spend", value: 300 }, { metric: "sessions", value: 10000 }, { metric: "sessions_converted", value: 90 }] } });
    await post({ ...envelope("w-p2s-1", "p2s", wk), records: { observations: [{ metric: "revenue", value: 400 }, { metric: "orders", value: 12 }, { metric: "ad_spend", value: 50 }] } });
    expect(queued.length).toBeLessThanOrEqual(2);                         // imports close together share checks
    const results = await drain();
    const made = results.find((x) => x?.created);
    expect(made).toMatchObject({ created: { revision: 1 }, due: { missing: [] } });
    const revs = await autoRevisions();
    expect(revs).toHaveLength(1);
    expect(revs[0].content.performance[0].metrics.find((m: any) => m.key === "revenue").value.value).toBe(1200);
    // Same figures as the Reports page builds for the same week.
    const manual = await call("viewer", "GET", `/business/sb/summary?start=${wk.start}&end=${wk.end}&compare=previous_period`);
    expect(revs[0].content.performance[0].metrics.find((m: any) => m.key === "ad_spend").value.value).toBe(manual.body.metrics.find((m: any) => m.key === "ad_spend").value.value);
    // Funnel rates carry the counts they were calculated from (their actual denominator).
    const conv = revs[0].content.funnel.find((m: any) => m.key === "conversion_rate");
    expect(conv.counts).toMatchObject({ numerator: { key: "sessions_converted", value: { value: 90 } }, denominator: { key: "sessions", value: { value: 10000 } } });
    expect(conv.value.value).toBeCloseTo(0.009);
    // Restricted sections never reach the feed.
    expect(JSON.stringify(revs[0].content.performance)).not.toMatch(/gross_profit|margin|product_cost/);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ ok: true, body: { revision: 1 } });
    const audit = await q("select count(*)::int n from audit_events where actor = $1 and action = 'report.publish'", [AUTO_REPORT_ACTOR]);
    expect(audit[0].n).toBe(1);
  });

  it("a repeat check with unchanged data writes and delivers nothing", async () => {
    await enqueueWeeklyReport("manual", "editor@example.test");
    const [r] = await drain();
    expect(r).toMatchObject({ created: null, corrections: [] });
    expect(await autoRevisions()).toHaveLength(1);
    expect(delivered).toHaveLength(1);
    // Read times alone never change the fingerprint.
    const c = (await autoRevisions())[0].content;
    expect(fingerprintOf({ ...c, generated_on: "2099-01-01" })).toBe((await autoRevisions())[0].fingerprint);
  });

  it("a correction to the week adds revision 2 and keeps revision 1", async () => {
    await post({ ...envelope("w-sb-1b", "sb", wk, "week", { corrects: "w-sb-1" }), records: { observations: [{ metric: "revenue", value: 1250 }, { metric: "orders", value: 31 }] } });
    await drain();
    const revs = await autoRevisions();
    expect(revs.map((v: any) => [v.revision, v.corrects_revision])).toEqual([[1, null], [2, 1]]);
    expect(revs[0].content.performance[0].metrics.find((m: any) => m.key === "revenue").value.value).toBe(1200);
    expect(revs[1].content.performance[0].metrics.find((m: any) => m.key === "revenue").value.value).toBe(1250);
    expect(delivered.at(-1)).toMatchObject({ ok: true, body: { revision: 2 } });
    await expect(q("update report_revisions set content = '{}' where revision = 1")).rejects.toThrow(/report_revision_immutable/);
  });

  it("overlapping checks never add the same correction twice", async () => {
    await post({ ...envelope("w-sb-1c", "sb", wk, "week", { corrects: "w-sb-1b" }), records: { observations: [{ metric: "revenue", value: 1260 }, { metric: "orders", value: 31 }] } });
    await Promise.all([checkWeeklyReports(), checkWeeklyReports()]);
    expect((await autoRevisions()).map((v: any) => v.revision)).toEqual([1, 2, 3]);
    await drain();                                                        // the check the import queued finds nothing new
    expect((await autoRevisions()).map((v: any) => v.revision)).toEqual([1, 2, 3]);
  });

  it("a failed delivery is retried by the scheduler, without a new revision", async () => {
    hookStatus = 503;
    await post({ ...envelope("w-sb-1d", "sb", wk, "week", { corrects: "w-sb-1c" }), records: { observations: [{ metric: "revenue", value: 1270 }, { metric: "orders", value: 31 }] } });
    await drain();
    expect((await q("select status from report_deliveries d join report_revisions v on v.id = d.revision_id where v.revision = 4"))[0].status).toBe("failed");
    hookStatus = 200;
    await enqueueScheduled(new Date("2030-11-12T05:20:00Z"));
    await drain();
    expect((await q("select status from report_deliveries d join report_revisions v on v.id = d.revision_id where v.revision = 4"))[0].status).toBe("delivered");
    expect((await autoRevisions()).map((v: any) => v.revision)).toEqual([1, 2, 3, 4]);
  });

  it("the read-only API serves the automatic report with its state and completeness, not drafts or restricted sections", async () => {
    // A manual draft for another week stays a draft and its content is not served.
    const draft = await call("editor", "POST", "/reports", { kind: "weekly", business_id: "sb", period_start: "2030-10-26", period_end: "2030-11-01" });
    const list = await ro("/datasets/reports");
    const auto = list.body.data.find((r: any) => r.origin === "automatic");
    expect(auto).toMatchObject({ report_state: "corrected", current_revision: 4, period: { from: wk.start, to: wk.end }, business_id: null });
    const d = await ro(`/datasets/reports/${auto.id}`);
    expect(d.body.data.published_revision.completeness).toMatchObject({ complete: true, missing_weekly_figures: [] });
    expect(d.body.data.published_revision.completeness.source_updates.length).toBeGreaterThan(0);
    const content = d.body.data.published_revision.content;
    expect(Object.keys(content).sort()).toEqual(["activities", "advertising", "channels", "corporate", "corporate_gifts", "funnel", "generated_on", "p2s_products", "performance", "period", "products", "promotions"]);
    // The full report, minus anything financial: no profitability section, and product lists without vendors, costs or profit.
    const text = JSON.stringify(content);
    expect(text).not.toMatch(/gross_?[pP]rofit|margin|vendor|product_cost|shipping_cost|grossProfit|profitability/);
    expect(content.products).toMatchObject({ top: expect.any(Array), growing: expect.any(Array), new_gaining: expect.any(Array), totals: expect.any(Object) });
    for (const row of [...content.products.top, ...content.p2s_products.top]) expect(Object.keys(row).sort()).toEqual(["category", "change", "channel", "dropped", "is_new", "orders", "revenue", "title", "units", "url"]);
    expect((await ro(`/datasets/reports/${draft.body.id}`)).body.data.published_revision).toBeNull();
    // Reading never writes or compiles.
    const before = (await q("select count(*)::int n from report_revisions"))[0].n;
    await ro("/datasets/reports"); await ro(`/datasets/reports/${auto.id}`);
    expect((await q("select count(*)::int n from report_revisions"))[0].n).toBe(before);
  });

  it("an explicit check can compile a due week with missing figures, labelled as such; manual reports stay intact", async () => {
    const manual = await call("editor", "POST", "/reports", { kind: "weekly", business_id: null, period_start: "2030-11-09", period_end: "2030-11-15" });
    expect((await call("viewer", "POST", "/reports/automation/check", { force: true })).status).toBe(403);
    vi.setSystemTime(new Date("2030-11-19T05:00:00Z"));                // Nov 9-15 due, nothing sent for it
    expect((await checkWeeklyReports()) as any).toMatchObject({ created: null });           // not without its weekly figures
    await enqueueWeeklyReport("manual", "editor@example.test", true);   // what "Compile with missing figures" queues
    await drain();
    const st = await weeklyReportStatus();
    expect(st.latest).toMatchObject({ period_start: "2030-11-09", revision: 1 });
    expect(st.latest.completeness.complete).toBe(false);
    expect(st.latest.completeness.missing_weekly_figures.length).toBeGreaterThan(0);
    expect((await q("select state from report_revisions where report_id = $1", [manual.body.id])).map((x: any) => x.state)).toEqual(["draft"]);
  });

  it("serves a specific published revision on request, and nothing for drafts or unknown revisions", async () => {
    const auto = (await ro("/datasets/reports")).body.data.find((r: any) => r.origin === "automatic" && r.period.from === wk.start);
    const r1 = await ro(`/datasets/reports/${auto.id}?revision=1`);
    expect(r1.status).toBe(200);
    expect(r1.body.data.published_revision.revision).toBe(1);
    expect(r1.body.data.published_revision.content.performance[0].metrics.find((m: any) => m.key === "revenue").value.value).toBe(1200);
    expect((await ro(`/datasets/reports/${auto.id}?revision=99`)).body.data.published_revision).toBeNull();
    expect((await ro(`/datasets/reports/${auto.id}?revision=abc`)).status).toBe(400);
    // The list names every published revision, so a receiver can fetch each one it is missing.
    expect(auto.revisions.filter((v: any) => v.state === "published").map((v: any) => v.revision)).toEqual([1, 2, 3, 4]);
  });

  it("revisions compiled before delivery was configured are sent once the settings are added", async () => {
    const saved = { url: process.env.COMMAND_CENTER_REPORT_HOOK_URL, secret: process.env.COMMAND_CENTER_REPORT_HOOK_SECRET };
    delete process.env.COMMAND_CENTER_REPORT_HOOK_URL; delete process.env.COMMAND_CENTER_REPORT_HOOK_SECRET;
    const n = delivered.length;
    await post({ ...envelope("w-sb-1e", "sb", wk, "week", { corrects: "w-sb-1d" }), records: { observations: [{ metric: "revenue", value: 1280 }, { metric: "orders", value: 31 }] } });
    await drain();
    const status = async () => (await q(`select d.status from report_deliveries d join report_revisions v on v.id = d.revision_id join reports r on r.id = v.report_id
                                         where r.origin = 'automatic' and r.period_start = $1 and v.revision = 5`, [wk.start]))[0]?.status;
    expect(await status()).toBe("not_configured");
    expect(delivered.length).toBe(n);
    // Not configured: the schedule does not keep re-queueing it.
    await q("update sync_jobs set status = 'abandoned' where status in ('queued','running')");
    await enqueueScheduled(new Date("2030-11-19T06:20:00Z"));
    expect(queued).toHaveLength(0);
    // Settings added (and the site redeployed): the next scheduled tick sends it, without a new revision.
    Object.assign(process.env, { COMMAND_CENTER_REPORT_HOOK_URL: saved.url, COMMAND_CENTER_REPORT_HOOK_SECRET: saved.secret });
    await enqueueScheduled(new Date("2030-11-19T06:35:00Z"));
    await drain();
    expect(await status()).toBe("delivered");
    expect(delivered.slice(n).some((d) => d.ok && d.body.revision === 5)).toBe(true);
    expect((await q("select count(*)::int n from report_revisions v join reports r on r.id = v.report_id where r.origin = 'automatic' and r.period_start = $1", [wk.start]))[0].n).toBe(5);
  });

  it("can be turned off", async () => {
    process.env.AUTO_WEEKLY_REPORT = "off";
    expect(await checkWeeklyReports()).toEqual({ outcome: "off" });
    delete process.env.AUTO_WEEKLY_REPORT;
  });
});
