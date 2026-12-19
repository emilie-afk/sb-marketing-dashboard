// Read-only `views` dataset (synthetic data): off unless named in READONLY_API_DATASETS; when on, the page figures
// (products, vendors, profit included) with internal metadata removed; filters behave as documented.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { freshDb, call, submit, q, closePool, app } from "./helpers";
import { envelope, weekRange, scorecardLayout } from "./fixtures/synthetic";

const TOKEN = "synthetic-readonly-token-aaaaaaaaaaaaaaaaaaaa";
const SECRET_TEXT = "synthetic-internal-error-text-ZZ91";
const SECRET_CONFIG = "synthetic-config-value-QQ42";
const week = weekRange(0), prev = weekRange(1);
const ro = async (path: string, token: string | null = TOKEN, init: RequestInit = {}) => {
  const r = await app(new Request(`http://localhost/api/readonly/v1${path}`, { ...init, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) } }));
  return { status: r.status, body: (await r.json()) as any, text: "" };
};
const raw = async (path: string) => {
  const r = await app(new Request(`http://localhost/api/readonly/v1${path}`, { headers: { authorization: `Bearer ${TOKEN}` } }));
  return { status: r.status, text: await r.text() };
};
const range = `from=${week.start}&to=${week.end}`;

beforeAll(async () => {
  process.env.TRACKED_CHANNELS = "online_store:Online store,amazon:Marketplace A";
  process.env.SCORECARD_LAYOUT = JSON.stringify(scorecardLayout);
  await freshDb();
  Object.assign(process.env, { READONLY_API_ENABLED: "true", READONLY_API_TOKEN: TOKEN });
  await submit({ ...envelope("rv-prev", "sb", prev), records: { observations: [{ metric: "revenue", value: 800 }, { metric: "orders", value: 25 }] } });
  await submit({ ...envelope("rv-week", "sb", week), records: { observations: [{ metric: "revenue", value: 1200 }, { metric: "orders", value: 30 }] } });
  // Internal metadata that must never leave: error text and settings on every source, sync bookkeeping on promotions.
  await q(`insert into source_connections (id, label, kind, status) values ('pull.gross_profit', 'Gross Profit', 'pull', 'failing')
           on conflict (id) do nothing`);
  await q(`update source_connections set last_error = $1, config = jsonb_build_object('endpoint_hint', $2::text), last_failure_at = now()`, [SECRET_TEXT, SECRET_CONFIG]);
  const p = await call("editor", "POST", "/promotions", { business_id: "sb", title: "Synthetic promo",
    start_date: week.start, end_date: week.end, offer: "10% off" });
  if (p.status !== 200 && p.status !== 201) throw new Error("promotion setup failed " + p.status + JSON.stringify(p.body));
  await q("update promotions set review_state = 'needs_review', missing_from_source_since = now()");
});
afterAll(async () => { delete process.env.READONLY_API_ENABLED; delete process.env.READONLY_API_TOKEN; delete process.env.READONLY_API_DATASETS; await closePool(); });

describe("switch", () => {
  it("is off unless READONLY_API_DATASETS names it; other datasets are unaffected", async () => {
    delete process.env.READONLY_API_DATASETS;
    expect((await ro(`/datasets/views?view=summary&business=sb&${range}`)).status).toBe(403);
    expect((await ro("/datasets/sources")).status).toBe(200);
    process.env.READONLY_API_DATASETS = "metrics,advertising,promotions,tasks,reports,sources,views";
    expect((await ro(`/datasets/views?view=summary&business=sb&${range}`)).status).toBe(200);
    // still read-only
    expect((await ro("/datasets/views?view=summary", TOKEN, { method: "POST" })).status).toBe(405);
  });
});

describe("figures", () => {
  it("summary equals the page for the same period", async () => {
    const page = (await call("viewer", "GET", `/business/sb/summary?start=${week.start}&end=${week.end}&compare=previous_period`)).body;
    const { status, body } = await ro(`/datasets/views?view=summary&business=sb&${range}&compare=previous_period`);
    expect(status).toBe(200);
    expect(body.data.metrics).toEqual(page.metrics);
    expect(body.period).toEqual({ from: week.start, to: week.end });
    // Task Tracker work summary is included, as on the page (approved scope).
    expect(body.data.work).toEqual(page.work);
  });
  it("profitability is served (approved scope), with its source reduced to name and status", async () => {
    const { status, body } = await ro(`/datasets/views?view=profitability&business=sb&${range}`);
    expect(status).toBe(200);
    expect(body.data.metrics.map((m: any) => m.key)).toContain("gross_profit");
    expect(Object.keys(body.data.source).sort()).toEqual(["blocked_reason", "business_id", "has_error", "id", "kind", "label", "last_failure_at", "last_success_at", "status"]);
    expect(body.data.source.has_error).toBe(true);
  });
});

describe("internal metadata never leaves", () => {
  for (const v of ["overview", "summary", "sales", "vendors", "profitability", "advertising", "promotions", "calendar"]) {
    it(`${v}: no error text, settings or sync bookkeeping`, async () => {
      const { status, text } = await raw(`/datasets/views?view=${v}&business=sb&${v === "calendar" ? "" : range}`);
      expect(status).toBe(200);
      for (const s of [SECRET_TEXT, SECRET_CONFIG, "last_error", "\"config\"", "review_state", "missing_from_source_since", "\"plans\""]) expect(text).not.toContain(s);
    });
  }
  it("overview's source status keeps names, dates and has_error only", async () => {
    const { body } = await ro(`/datasets/views?view=overview&${range}`);
    const s = body.data.status ?? null;
    expect(s?.sources?.length).toBeGreaterThan(0);
    for (const x of s.sources) { expect(Object.keys(x)).not.toContain("last_error"); expect(x).toHaveProperty("has_error"); }
    expect(body.filters).toEqual({ view: "overview", business: null });
  });
  it("promotions keep their business fields", async () => {
    const { body } = await ro(`/datasets/views?view=promotions&business=sb`);
    const p = (body.data.promotions ?? []).find((x: any) => x.title === "Synthetic promo");
    expect(p.offer).toBe("10% off"); expect(p.execution_status).toBeTruthy(); expect(p.review_state).toBeUndefined();
  });
});

describe("filters", () => {
  it("channel takes the stored channel scopes and applies to sales and vendors only", async () => {
    expect((await ro(`/datasets/views?view=sales&business=sb&${range}&channel=channel:shopify_report`)).status).toBe(200);
    expect((await ro(`/datasets/views?view=vendors&business=sb&${range}&channel=online_store`)).status).toBe(200);
    expect((await ro(`/datasets/views?view=sales&business=sb&${range}&channel=${encodeURIComponent("x' or 1=1")}`)).status).toBe(400);
    expect((await ro(`/datasets/views?view=summary&business=sb&${range}&channel=online_store`)).status).toBe(400);
  });
  it("calendar honours the business and the 400-day limit, and returns no plans", async () => {
    expect((await ro("/datasets/views?view=calendar&from=2026-01-01&to=2027-03-01")).status).toBe(400);
    const all = await ro("/datasets/views?view=calendar&from=2026-01-01&to=2026-12-31");
    const sb = await ro("/datasets/views?view=calendar&business=p2s&from=2026-01-01&to=2026-12-31");
    expect(all.status).toBe(200); expect(sb.status).toBe(200);
    expect(sb.body.filters.business).toBe("p2s");
    for (const it of sb.body.data.items) { expect(it.plans).toBeUndefined(); if (it.brands?.length) expect(it.brands).toContain("p2s"); }
    for (const it of all.body.data.items) for (const p of it.promotions) expect(Object.keys(p).sort()).toEqual(["business", "end_date", "id", "start_date", "status", "title"]);
  });
  it("view is required and must be known", async () => {
    expect((await ro(`/datasets/views?${range}`)).status).toBe(400);
    expect((await ro(`/datasets/views?view=settings&${range}`)).status).toBe(400);
  });
});
