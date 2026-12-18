// Read-only API for the management dashboard (synthetic data): its own credential, read-only, owned figures only,
// and the same numbers as the pages for the same period.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { freshDb, call, submit, q, closePool, app } from "./helpers";
import { envelope, weekRange, scorecardLayout } from "./fixtures/synthetic";

const TOKEN = "synthetic-readonly-token-aaaaaaaaaaaaaaaaaaaa";
const week = weekRange(0), prev = weekRange(1);
const ro = async (path: string, token: string | null = TOKEN, init: RequestInit = {}) => {
  const r = await app(new Request(`http://localhost/api/readonly/v1${path}`, { ...init, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) } }));
  return { status: r.status, body: (await r.json()) as any };
};
const state = async () => (await q(`select (select count(*) from import_runs) i, (select count(*) from observations) o, (select count(*) from audit_events) a,
  (select count(*) from rate_limits) r, (select count(*) from tasks) t, (select count(*) from sync_jobs) j`))[0];

beforeAll(async () => {
  process.env.TRACKED_CHANNELS = "online_store:Online store,amazon:Marketplace A";
  process.env.SCORECARD_LAYOUT = JSON.stringify(scorecardLayout);
  await freshDb();
  Object.assign(process.env, { READONLY_API_ENABLED: "true", READONLY_API_TOKEN: TOKEN });
  await submit({ ...envelope("ro-prev", "sb", prev), records: { observations: [{ metric: "revenue", value: 800 }, { metric: "orders", value: 25 }] } });
  await submit({ ...envelope("ro-week", "sb", week), records: { observations: [{ metric: "revenue", value: 1200 }, { metric: "orders", value: 30 }] } });
  expect((await call("editor", "POST", "/tasks", { title: "Synthetic dashboard task", business_id: "sb", status: "todo", due_date: week.end })).status).toBe(200);
});
afterAll(async () => { delete process.env.READONLY_API_ENABLED; delete process.env.READONLY_API_TOKEN; await closePool(); });

describe("credential", () => {
  it("fails closed and keeps sessions and other secrets out", async () => {
    process.env.READONLY_API_ENABLED = "no";
    expect((await ro("/datasets/sources")).status).toBe(503);
    process.env.READONLY_API_ENABLED = "true";
    expect((await ro("/datasets/sources", null)).status).toBe(401);
    expect((await ro("/datasets/sources", process.env.SESSION_SECRET!)).status).toBe(401);
    const viewerCookie = await import("./helpers").then((h) => h.as("viewer"));
    expect((await ro("/datasets/sources", null, { headers: { cookie: `mkd_session=${viewerCookie}` } })).status).toBe(401);
    // the read-only token reaches no session route and cannot write
    expect((await app(new Request("http://localhost/api/overview", { headers: { authorization: `Bearer ${TOKEN}` } }))).status).toBe(401);
    expect((await ro("/datasets/tasks", TOKEN, { method: "POST" })).status).toBe(405);
    expect((await app(new Request("http://localhost/api/submissions", { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: "{}" }))).status).toBe(401);
  });
});

describe("datasets", () => {
  it("metrics equal the business summary for the same period and comparison", async () => {
    const page = (await call("viewer", "GET", `/business/sb/summary?start=${week.start}&end=${week.end}&compare=previous_period`)).body.metrics;
    const { status, body } = await ro(`/datasets/metrics?business=sb&from=${week.start}&to=${week.end}`);
    expect(status).toBe(200);
    for (const k of ["revenue", "orders", "aov"]) {
      const a = page.find((m: any) => m.key === k), b = body.data.find((m: any) => m.key === k);
      expect(b.value.value).toBe(a.value.value); expect(b.value.state).toBe(a.value.state); expect(b.change).toEqual(a.change);
    }
    expect(body.period).toEqual({ from: week.start, to: week.end });
    expect(body.data.map((m: any) => m.key)).not.toContain("gross_profit");
    expect(body.data_updated_at).not.toBeNull();
    expect((await ro("/datasets/metrics")).status).toBe(400);
  });
  it("missing figures are reported as missing, never zero", async () => {
    const { body } = await ro("/datasets/metrics?business=p2s&from=2026-01-01&to=2026-01-07");
    for (const m of body.data) { expect(m.value.state).not.toBe("value"); expect(m.value.value).toBeNull(); }
    expect(body.status).toBe("partial");
  });
  it("tasks are the dashboard's own, with allowlisted fields", async () => {
    const { body } = await ro(`/datasets/tasks?from=${week.start}&to=${week.end}`);
    expect(body.data.map((t: any) => t.title)).toContain("Synthetic dashboard task");
    expect(Object.keys(body.data[0]).sort()).toEqual(["activity", "business_id", "completed_at", "due_date", "id", "occurrence_date", "owner", "promotion", "recurrence", "source", "status", "task_id", "title", "updated_at"]);
  });
  it("sources carry no error text", async () => {
    await q("update source_connections set last_error = 'SYNTHETIC SECRET ERROR' where id = (select id from source_connections limit 1)");
    const { body } = await ro("/datasets/sources");
    expect(JSON.stringify(body)).not.toContain("SYNTHETIC SECRET ERROR");
    expect(body.data.sources.some((s: any) => s.has_error)).toBe(true);
  });
  it("reads write nothing", async () => {
    const before = await state();
    for (const p of ["", "/datasets/sources", "/datasets/promotions", "/datasets/reports", "/datasets/advertising?business=sb", `/datasets/metrics?business=sb&from=${week.start}&to=${week.end}`, "/datasets/tasks"])
      expect((await ro(p)).status).toBe(200);
    expect(await state()).toEqual(before);
  });
});

describe("published report content", () => {
  it("serves the app's own report sections (channels and funnel included), not figures copied from other apps", async () => {
    const created = await call("editor", "POST", "/reports", { kind: "weekly", business_id: "sb", period_start: week.start, period_end: week.end });
    expect((await call("editor", "POST", `/reports/${created.body.id}/publish`)).status).toBe(200);
    const r = await ro(`/datasets/reports/${created.body.id}`);
    expect(r.status).toBe(200);
    const c = r.body.data.published_revision.content;
    expect(Object.keys(c).sort()).toEqual(["activities", "advertising", "channels", "funnel", "generated_on", "performance", "period", "promotions"]);
    expect(c.channels.total.revenue).toBe(1200);
    expect(c.funnel.map((m: any) => m.key)).toContain("conversion_rate");
  });
});
