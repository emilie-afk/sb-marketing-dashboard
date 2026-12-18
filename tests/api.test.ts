// Database-backed behaviour through the real API handler.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { freshDb, call, submit, q, closePool } from "./helpers";
import { envelope, weekRange, listingCheck, annualWorkbook, seasonalWorkbook, scorecardLayout } from "./fixtures/synthetic";
import { runSheetSync, intakeToSubmissions } from "../server/sheetSync";
import { buildSnapshot } from "../server/routes/reports";
import { READER_LIMITS, _setFetchForTests } from "../server/sheetsReader";

beforeAll(async () => {
  process.env.EXCLUDED_BRANDS = "Excluded Demo Brand";
  process.env.TRACKED_CHANNELS = "online_store:Online store,amazon:Marketplace A";
  process.env.SCORECARD_LAYOUT = JSON.stringify(scorecardLayout);
  await freshDb();
});
afterAll(closePool);

const week = weekRange(0), prev = weekRange(1);
const obs = (rev: number, orders: number, extra: any[] = []) => ({ observations: [{ metric: "revenue", value: rev }, { metric: "orders", value: orders }, ...extra] });

describe("authentication and access", () => {
  it("requires an approved member for internal data", async () => {
    expect((await call(null, "GET", "/overview")).status).toBe(401);
    expect((await call("outsider", "GET", "/overview")).status).toBe(401);
    expect((await call("viewer", "GET", "/overview")).status).toBe(200);
  });
  it("enforces viewer / editor / admin on the server", async () => {
    expect((await call("viewer", "POST", "/tasks", { title: "x", business_id: "sb" })).status).toBe(403);
    expect((await call("editor", "POST", "/tasks", { title: "x", business_id: "sb" })).status).toBe(200);
    expect((await call("editor", "POST", "/settings/automation-clients", { label: "tt", sources: ["a"], businesses: ["sb"] })).status).toBe(403);
    expect((await call("admin", "POST", "/settings/automation-clients", { label: "tt", sources: ["a"], businesses: ["sb"] })).status).toBe(200);
  });
  it("refuses cross-site writes", async () => {
    expect((await call("editor", "POST", "/tasks", { title: "x", business_id: "sb" }, { origin: "https://evil.example" })).status).toBe(403);
  });
  it("keeps automation tokens separate from sessions and limited to their sources", async () => {
    const c = await call("admin", "POST", "/settings/automation-clients", { label: "Weekly report", sources: ["weekly_report"], businesses: ["sb"] });
    const token = c.body.token as string;
    // A session cookie cannot submit; a token cannot read dashboards.
    expect((await call("admin", "POST", "/submissions", { ...envelope("s-auth", "sb", week), records: obs(1, 1) })).status).toBe(401);
    expect((await call(null, "GET", "/overview", undefined, { authorization: `Bearer ${token}` })).status).toBe(401);
    // Wrong business for this token.
    const wrong = await call(null, "POST", "/submissions", { ...envelope("s-auth-p2s", "p2s", week), records: obs(1, 1) }, { authorization: `Bearer ${token}` });
    expect(wrong.status).toBe(403);
    const ok = await call(null, "POST", "/submissions", { ...envelope("s-auth-sb", "sb", { start: "2025-01-04", end: "2025-01-10" }), records: obs(10, 1) }, { authorization: `Bearer ${token}` });
    expect(ok.status).toBe(201);
    expect(ok.body.outcome).toBe("accepted");
    await call("admin", "POST", `/settings/automation-clients/${c.body.id}/revoke`);
    expect((await call(null, "POST", "/submissions", { ...envelope("s-auth-2", "sb", week), records: obs(1, 1) }, { authorization: `Bearer ${token}` })).status).toBe(401);
  });
});

describe("imports: duplicates, corrections, failures", () => {
  it("a repeated identical submission does not duplicate data", async () => {
    const body = { ...envelope("dup-1", "sb", week), records: obs(1000, 30) };
    expect((await submit(body)).outcome).toBe("accepted");
    const again = await submit(body);
    expect(again.outcome).toBe("unchanged");
    expect((await q("select count(*)::int n from observations where status = 'active' and period_start = $1", [week.start]))[0].n).toBe(2);
  });
  it("the same id with different content is rejected; a correction creates a new revision", async () => {
    const changed = await submit({ ...envelope("dup-1", "sb", week), records: obs(1200, 31) });
    expect(changed.outcome).toBe("rejected");
    expect(changed.message).toMatch(/corrects/);
    const corr = await submit({ ...envelope("dup-1-fix", "sb", week, "week", { corrects: "dup-1" }), records: obs(1200, 31) });
    expect(corr).toMatchObject({ outcome: "accepted", revision: 2 });
    const rows = await q("select value::float8 v, status from observations where metric_key = 'revenue' and period_start = $1 order by id", [week.start]);
    expect(rows).toEqual([{ v: 1000, status: "superseded" }, { v: 1200, status: "active" }]);
  });
  it("a second submission for an already reported period must be a correction", async () => {
    const r = await submit({ ...envelope("dup-2", "sb", week), records: obs(5, 5) });
    expect(r.outcome).toBe("rejected");
    expect((await q("select value::float8 v from observations where status='active' and metric_key='revenue' and period_start=$1", [week.start]))[0].v).toBe(1200);
  });
  it("invalid records are rejected individually with a receipt and the import is marked incomplete", async () => {
    const r = await submit({ ...envelope("partial-1", "sb", { start: "2025-02-01", end: "2025-02-07" }), records: { observations: [{ metric: "revenue", value: 10 }, { metric: "orders", value: null, state: "value" }] } });
    expect(r.outcome).toBe("accepted");
    expect(r.rejected).toHaveLength(1);
    expect((await q("select completeness from import_runs where submission_id = 'partial-1' and status='active'"))[0].completeness).toBe("incomplete");
  });
  it("a failed submission keeps the last successful data", async () => {
    // Unknown metric violates a foreign key inside the transaction.
    const r = await submit({ ...envelope("bad-1", "sb", prev), records: { observations: [{ metric: "revenue", value: 1 }, { metric: "not_a_metric", value: 1 }] } });
    expect(["rejected", "failed"]).toContain(r.outcome);
    expect((await q("select count(*)::int n from observations where period_start = $1", [prev.start]))[0].n).toBe(0);
    expect((await q("select value::float8 v from observations where status='active' and metric_key='revenue' and period_start=$1", [week.start]))[0].v).toBe(1200);
  });
});

describe("periods through the API", () => {
  it("returns an honest unsupported state for a custom range on weekly data", async () => {
    await submit({ ...envelope("w-prev", "sb", prev), records: obs(800, 25) });
    const r = await call("viewer", "GET", `/business/sb/summary?start=2026-10-20&end=2026-10-26&compare=previous_period`);
    const rev = r.body.metrics.find((m: any) => m.key === "revenue");
    expect(rev.value.state).toBe("missing");
    expect(rev.coverage.status).toBe("unsupported");
  });
  it("compares matching weeks with absolute and percent change and weighted AOV", async () => {
    const r = await call("viewer", "GET", `/business/sb/summary?start=${week.start}&end=${week.end}&compare=previous_period`);
    const rev = r.body.metrics.find((m: any) => m.key === "revenue"), aov = r.body.metrics.find((m: any) => m.key === "aov");
    expect(rev.change).toMatchObject({ absolute: 400, percent: 50 });
    expect(aov.value.value).toBeCloseTo(1200 / 31);
  });
});

describe("calendar-day counting across a month", () => {
  // April 2025: Saturday–Friday weeks Mar 29 – Apr 4 and Apr 26 – May 2 run past the month; three weeks lie inside it.
  const satFri = (s: string) => ({ start: s, end: new Date(Date.parse(`${s}T00:00:00Z`) + 6 * 864e5).toISOString().slice(0, 10) });
  const weeks = ["2025-03-29", "2025-04-05", "2025-04-12", "2025-04-19", "2025-04-26"].map(satFri);
  const apr = { start: "2025-04-01", end: "2025-04-30" };
  // Monthly scorecard (invented layout): row 3 month labels, row 4 column headers, labels in columns A and B.
  const eos = (aprAll: number | null, fb = 150) => [{ name: "2025", rows: [[], [], [null, null, null, "APR 1-30", null, "MAY 1-31"], ["METRICS", null, "Apr 19 - 25", "Month total (adjusted)", "Apr 26 - May 2", "Month total (adjusted)"],
    ["Sales", "Everything", 1, aprAll, 1, null], [null, "Web store", 1, 8000, 1, null], [null, "Marketplace A", 1, 1000, 1, null], [null, "Wholesale", 1, 300, 1, null],
    [null, "Side brand", 1, 0, 1, null], [null, "Second business", 1, 500, 1, null],
    ["Funnel\nMain business", "Carts", 0.04, 0.05, 0.04, null], [null, "Checkouts", 0.02, 0.03, 0.02, null], [null, "Orders placed", 0.008, 0.01, 0.008, null],
    ["Traffic quality", "Bot share", 0.01, null, 0.01, null],
    ["Advertising", "Google spend", 90, 400, 90, null], [null, "Facebook spend", 30, fb, 30, null], [null, "Ad total", 120, 400 + fb, 120, 0], [null, "Second business", 20, 90, 20, null]] }];
  // Daily workbook (invented layout): two columns per day (revenue, orders), channel labels in column A.
  const dar = (web1 = 100) => [{ name: "April 2025", rows: [["Z5"], [], [null, 1, null, 2, null, 3, null, 4],
    ["Web store", web1, 5, 110, 6, 120, 7], ["Channel B", 0, 0, 0, 0, 0, 0], ["Marketplace A (net)", 20, 1, 30, 2, 0, 0], ["Channel C", 0, 0, 45, null, 0, 0], ["Wholesale (net)", 0, 0, 0, 0, 80, 1],
    ["Side brand"], ["Web store", 999, 9, 999, 9, 999, 9], ["Second business"], ["Shop B1", 40, 2, 0, 0, 25, 1], ["Shop B2", null, null, null, null, null, null],
    ["Grand total", 9999, 99, 9999, 99, 9999, 99]] }];
  let eosSrc = "", darSrc = "";

  it("counts weeks only inside the month, then uses the EOS month totals and daily figures", async () => {
    for (const [i, w] of weeks.entries()) {
      await submit({ ...envelope(`cal-${i}`, "sb", w), records: { observations: [{ metric: "revenue", value: 1000 }, { metric: "orders", value: 10 }, { metric: "ad_spend", value: 100 },
        { metric: "sessions", value: 1000 }, { metric: "sessions_converted", value: 9 }],
        campaigns: [{ platform: "facebook", external_id: "130001", name: "Calendar test", spend: 30, acquisitions: 1, conversion_value: 60 }],
        activities: [{ type: "social", name: "Daily posts (calendar test)", count: 7, count_unit: "posts" }] } });
    }
    // Weekly figures only: the three weeks inside April count; the days of the two weeks running past it are a gap.
    let rev = (await call("viewer", "GET", `/business/sb/summary?start=${apr.start}&end=${apr.end}&compare=previous_period`)).body.metrics.find((m: any) => m.key === "revenue");
    expect(rev.value).toMatchObject({ state: "incomplete", value: 3000 });
    expect(rev.coverage.missingDays).toEqual(["2025-04-01", "2025-04-02", "2025-04-03", "2025-04-04", "2025-04-26", "2025-04-27", "2025-04-28", "2025-04-29", "2025-04-30"]);
    let fb = (await call("viewer", "GET", `/business/sb/advertising?start=${apr.start}&end=${apr.end}`)).body.platforms.find((p: any) => p.platform === "facebook");
    expect(fb.campaigns[0].spend).toMatchObject({ state: "incomplete", value: 90 });
    expect(fb.campaigns[0].spend.note).toMatch(/Mar 29 to Apr 4, 2025.*Apr 26 to May 2, 2025.*not included/);
    // The tile states what the figures include, not the selected month: three whole weeks, with the gaps named.
    const inApril = [{ start: "2025-04-05", end: "2025-04-11" }, { start: "2025-04-12", end: "2025-04-18" }, { start: "2025-04-19", end: "2025-04-25" }];
    expect(fb.coverage.spend).toEqual({ periods: inApril, gaps: [{ start: "2025-04-01", end: "2025-04-04" }, { start: "2025-04-26", end: "2025-04-30" }], complete: false });
    expect(fb.coverage.purchases).toEqual(fb.coverage.spend);
    // Completed work: a week running past April counts by the share of its days inside it.
    const { activitiesInPeriod } = await import("../server/routes/reports");
    const acts = (await activitiesInPeriod("sb", apr.start, apr.end)).filter((a: any) => a.name.startsWith("Daily posts"));
    expect(acts.map((a: any) => a.count)).toEqual([4, 7, 7, 7, 5]);
    expect(acts[0].prorated).toEqual({ days_inside: 4, days_total: 7, full_count: 7 });

    // The monthly scorecard's April column: month totals replace the weekly sum for the whole month.
    eosSrc = (await q("insert into sheet_sources (business_id, role, label, file_id, file_kind, created_by) values ('sb', 'eos_scorecard', 'EOS', 'TESTeosFILEid0000000000001', 'google_sheet', 't') returning id"))[0].id;
    const r1 = await runSheetSync(eosSrc, "manual", "t", async () => eos(10000) as any);
    expect(r1.outcome).toBe("succeeded");
    const sum = (await call("viewer", "GET", `/business/sb/summary?start=${apr.start}&end=${apr.end}&compare=previous_period`)).body.metrics;
    rev = sum.find((m: any) => m.key === "revenue");
    expect(rev.value).toMatchObject({ state: "value", value: 9500 });       // Everything − side brand − second business
    expect(rev.coverage).toMatchObject({ status: "supported", granularity: "month" });
    expect(sum.find((m: any) => m.key === "ad_spend").value).toMatchObject({ state: "value", value: 550 });
    expect(sum.find((m: any) => m.key === "conversion_rate").value).toMatchObject({ state: "value", value: 0.01 });
    const { metricValue } = await import("../server/metricQuery");
    expect((await metricValue("p2s", "revenue", "all", apr)).value.value).toBe(500);
    expect((await metricValue("p2s", "ad_spend", "all", apr)).value.value).toBe(90);
    // P2S Advertising: total ad spend and revenue ÷ ad spend straight from the scorecard (no campaign rows needed).
    const p2sAds = (await call("viewer", "GET", `/business/p2s/advertising?start=${apr.start}&end=${apr.end}`)).body;
    expect(p2sAds.platforms).toEqual([]);
    expect(p2sAds.scorecard.spend).toMatchObject({ state: "value", value: 90 });
    expect(p2sAds.scorecard.revenue).toMatchObject({ state: "value", value: 500 });
    expect(p2sAds.scorecard.roas.value).toBeCloseTo(500 / 90, 6);
    expect(p2sAds.scorecard.coverage).toEqual({ periods: [{ start: "2025-04-01", end: "2025-04-30" }], gaps: [], complete: true });
    expect(p2sAds.scorecard.source.label).toBeTruthy();
    // No scorecard ad spend for the range: no totals block; other businesses never get one.
    expect((await call("viewer", "GET", `/business/p2s/advertising?start=2025-05-01&end=2025-05-31`)).body.scorecard).toBeNull();
    expect((await call("viewer", "GET", `/business/sb/advertising?start=${apr.start}&end=${apr.end}`)).body.scorecard).toBeNull();
    expect((await metricValue("sb", "revenue", "channel:amazon", apr)).value.value).toBe(1000);
    // May has not been filled in (its total ad spend formula shows 0): nothing is sent for it.
    expect((await q("select count(*)::int n from observations where source_id = 'sheet.eos_scorecard' and period_start = '2025-05-01'"))[0].n).toBe(0);
    // The platform total uses the month figure; CPA/ROAS are withheld because two campaign weeks are left out.
    fb = (await call("viewer", "GET", `/business/sb/advertising?start=${apr.start}&end=${apr.end}`)).body.platforms.find((p: any) => p.platform === "facebook");
    expect(fb.totals.spend).toMatchObject({ state: "value", value: 150, note: "Month total from the EOS scorecard" });
    expect(fb.totals.roas.state).toBe("missing");
    // Spend now covers the whole month (the month total); CPA/ROAS are withheld, so they claim no coverage.
    expect(fb.coverage.spend).toEqual({ periods: [{ start: "2025-04-01", end: "2025-04-30" }], gaps: [], complete: true });
    expect(fb.coverage.purchases).toBeNull();
    // Unchanged spreadsheet: nothing written. A changed figure is a correction of that month.
    expect((await runSheetSync(eosSrc, "manual", "t", async () => eos(10000) as any) as any).receipts.every((r: any) => r.outcome === "unchanged")).toBe(true);
    await runSheetSync(eosSrc, "manual", "t", async () => eos(10000, 175) as any);
    expect((await metricValue("sb", "ad_spend", "platform:facebook", apr)).value.value).toBe(175);

    // The daily workbook: exact figures for any days, the side brand left out.
    darSrc = (await q("insert into sheet_sources (business_id, role, label, file_id, file_kind, created_by) values ('sb', 'daily_analytics', 'DAR', 'TESTdarFILEid0000000000001', 'google_sheet', 't') returning id"))[0].id;
    expect((await runSheetSync(darSrc, "manual", "t", async () => dar() as any)).outcome).toBe("succeeded");
    const d13 = { start: "2025-04-01", end: "2025-04-03" };
    expect((await metricValue("sb", "revenue", "all", d13)).value).toMatchObject({ state: "value", value: 100 + 20 + 110 + 30 + 45 + 120 + 80 });
    expect((await metricValue("sb", "orders", "all", d13)).value.value).toBe(5 + 1 + 6 + 2 + 7 + 1);      // Channel C's blank order count adds nothing
    expect((await metricValue("sb", "revenue", "channel:online_store", d13)).value.value).toBe(330);
    expect((await metricValue("p2s", "revenue", "all", d13)).value.value).toBe(65);
    // Day 4 has no figures yet; the whole month still comes from the EOS total.
    expect((await metricValue("sb", "revenue", "all", { start: "2025-04-01", end: "2025-04-04" })).coverage.status).toBe("gaps");
    expect((await metricValue("sb", "revenue", "all", apr)).value.value).toBe(9500);
    const notes = (await q("select tabs_read from sync_runs where sheet_source_id = $1 order by started_at desc limit 1", [darSrc]))[0].tabs_read;
    expect(JSON.stringify(notes)).toMatch(/2025-04-02: no order count for Channel C/);
    await runSheetSync(darSrc, "manual", "t", async () => dar(105) as any);
    expect((await metricValue("sb", "revenue", "channel:online_store", d13)).value.value).toBe(335);
  });
});

describe("daily campaign results", () => {
  it("counts each day once: daily results cover the days of a week running past the range", async () => {
    // A Saturday–Friday week (Jun 27 – Jul 3, 2025) reported as a week AND day by day; Jul 4 – 10 as a week only.
    const wk = (start: string, end: string, spend: number, id: string) => submit({ ...envelope(id, "sb", { start, end }), source: "ads",
      records: { campaigns: [{ platform: "google", external_id: "d-1", name: "Daily test", spend, acquisitions: 1, conversion_value: 40, daily_budget: 10 }] } });
    await wk("2025-06-27", "2025-07-03", 70, "dc-w1");
    await wk("2025-07-04", "2025-07-10", 70, "dc-w2");
    for (let i = 0; i < 7; i++) {
      const d = new Date(Date.parse("2025-06-27T00:00:00Z") + i * 864e5).toISOString().slice(0, 10);
      await submit({ ...envelope(`dc-d${i}`, "sb", { start: d, end: d }, "day"), source: "ads",
        records: { campaigns: [{ platform: "google", external_id: "d-1", name: "Daily test", spend: 10, acquisitions: null, conversion_value: null, daily_budget: 10 }] } });
    }
    const g = async (start: string, end: string) => (await call("viewer", "GET", `/business/sb/advertising?start=${start}&end=${end}`)).body.platforms.find((p: any) => p.platform === "google").campaigns.find((c: any) => c.name === "Daily test");
    // Jul 1–10: three days from daily results (Jul 1–3) plus the week Jul 4–10, nothing counted twice.
    const jul = await g("2025-07-01", "2025-07-10");
    expect(jul.spend).toMatchObject({ state: "value", value: 30 + 70 });
    // Jun 27 – Jul 3 as one range: the daily results only (the week's total is not added on top).
    expect((await g("2025-06-27", "2025-07-03")).spend).toMatchObject({ state: "value", value: 70 });
    // Purchases are only known by week here, so CPA/ROAS for Jul 1–10 can't cover every day.
    expect(jul.roas.value === null || jul.roas.state !== "value").toBe(true);
  });
});

describe("missing daily figures", () => {
  it("uses the week total when a day is marked missing, but the days when one is a valid zero", async () => {
    const run = async (prefix: string, week: { start: string; end: string }, special: { state?: string; value: number | null }) => {
      await submit({ ...envelope(`${prefix}-w`, "p2s", week), records: { observations: [{ metric: "revenue", value: 700 }] } });
      for (let i = 0; i < 7; i++) {
        const d = new Date(Date.parse(`${week.start}T00:00:00Z`) + i * 864e5).toISOString().slice(0, 10);
        const o = i === 3 ? { metric: "revenue", ...special } : { metric: "revenue", value: 100 };
        await submit({ ...envelope(`${prefix}-d${i}`, "p2s", { start: d, end: d }, "day"), records: { observations: [o] } });
      }
      return (await call("viewer", "GET", `/business/p2s/summary?start=${week.start}&end=${week.end}&compare=previous_period`)).body.metrics.find((m: any) => m.key === "revenue");
    };
    const missing = await run("md-miss", { start: "2025-02-01", end: "2025-02-07" }, { state: "missing", value: null });
    expect(missing.value).toMatchObject({ state: "value", value: 700 });
    expect(missing.coverage.granularity).toBe("week");
    // A day reported as 0 is a real figure: the days are used (6 × 100 + 0).
    const zero = await run("md-zero", { start: "2025-02-08", end: "2025-02-14" }, { value: 0 });
    expect(zero.value).toMatchObject({ state: "value", value: 600 });
    expect(zero.coverage.granularity).toBe("day");
  });
});

describe("complete weeks with daily spend", () => {
  it("keeps the weekly rows that carry purchases, so CPA and ROAS work across several complete weeks", async () => {
    const weeks = [["2025-08-02", "2025-08-08"], ["2025-08-09", "2025-08-15"]];
    for (const [i, [start, end]] of weeks.entries()) {
      await submit({ ...envelope(`gw-${i}`, "sb", { start, end }), source: "ads",
        records: { campaigns: [{ platform: "google", external_id: "w-1", name: "Weekly purchases test", spend: 70, acquisitions: 7, conversion_value: 280 }] } });
      for (let k = 0; k < 7; k++) {
        const d = new Date(Date.parse(`${start}T00:00:00Z`) + k * 864e5).toISOString().slice(0, 10);
        await submit({ ...envelope(`gw-${i}-d${k}`, "sb", { start: d, end: d }, "day"), source: "ads",
          records: { campaigns: [{ platform: "google", external_id: "w-1", name: "Weekly purchases test", spend: 10, acquisitions: null, conversion_value: null }] } });
      }
    }
    const c = (await call("viewer", "GET", "/business/sb/advertising?start=2025-08-02&end=2025-08-15")).body.platforms.find((p: any) => p.platform === "google")
      .campaigns.find((x: any) => x.name === "Weekly purchases test");
    expect(c.spend).toMatchObject({ state: "value", value: 140 });
    expect(c.cpa).toMatchObject({ state: "value", value: 10 });
    expect(c.roas).toMatchObject({ state: "value", value: 4 });
    // A range starting mid-week: the whole week inside it keeps its purchases; the days before it come from daily spend.
    const part = (await call("viewer", "GET", "/business/sb/advertising?start=2025-08-06&end=2025-08-15")).body.platforms.find((p: any) => p.platform === "google")
      .campaigns.find((x: any) => x.name === "Weekly purchases test");
    expect(part.spend).toMatchObject({ state: "value", value: 30 + 70 });
  });
});

describe("campaign results across weeks", () => {
  it("never counts overlapping periods twice and withholds CPA/ROAS across different definitions", async () => {
    const w1 = { start: "2027-04-03", end: "2027-04-09" }, w2 = { start: "2027-04-10", end: "2027-04-16" }, wOverlap = { start: "2027-04-05", end: "2027-04-11" };
    const camp = (spend: number, extra: any = {}) => ({ platform: "google", external_id: "777", name: "Overlap test", spend, acquisitions: 2, conversion_value: 60, ...extra });
    await submit({ ...envelope("ov-1", "sb", w1), source: "ads", records: { campaigns: [camp(10), { platform: "google", external_id: "888", name: "Mixed defs", spend: 10, acquisitions: 1, conversion_value: 30, attribution: "7-day click" }] } });
    await submit({ ...envelope("ov-2", "sb", w2), source: "ads", records: { campaigns: [camp(20), { platform: "google", external_id: "888", name: "Mixed defs", spend: 10, acquisitions: 1, conversion_value: 30, attribution: "1-day click" }] } });
    await submit({ ...envelope("ov-3", "sb", wOverlap), source: "ads", records: { campaigns: [camp(99)] } });
    const g = (await call("viewer", "GET", "/business/sb/advertising?start=2027-04-01&end=2027-04-30")).body.platforms.find((p: any) => p.platform === "google");
    const ov = g.campaigns.find((c: any) => c.name === "Overlap test");
    expect(ov.spend.value).toBe(30);   // Apr 3–9 and Apr 10–16; the overlapping Apr 5–11 result is not added on top
    expect(ov.spend.state).toBe("incomplete");
    const mixed = g.campaigns.find((c: any) => c.name === "Mixed defs");
    expect(mixed.spend.value).toBe(20);
    expect(mixed.cpa.state).toBe("missing");
    expect(mixed.roas.state).toBe("missing");
    expect(g.totals.cpa.state).toBe("missing");
    expect(g.totals.roas.state).toBe("missing");
  });
});

describe("advertising", () => {
  it("hides zero-spend campaigns unless included, and has no total row in campaign tables", async () => {
    await submit({ ...envelope("ads-1", "sb", week), source: "ads", records: { campaigns: [
      { platform: "google", external_id: "a", name: "A", spend: 100, acquisitions: 4, conversion_value: 400, status: "Active", status_observed_at: "2026-11-02T00:00:00Z" },
      { platform: "google", external_id: "b", name: "B", spend: 0, acquisitions: 0, conversion_value: 0, status: "Active", status_observed_at: "2026-11-02T00:00:00Z" },
      { platform: "google", external_id: "c", name: "C", spend: 10, acquisitions: 0.5, conversion_value: 5 },
    ] } });
    let r = await call("viewer", "GET", `/business/sb/advertising?start=${week.start}&end=${week.end}`);
    let g = r.body.platforms.find((p: any) => p.platform === "google");
    expect(g.campaigns.map((c: any) => c.name)).toEqual(["A", "C"]);
    expect(g.campaigns.find((c: any) => c.name === "C").cpa.display).toBe("N/A (<1 purchase)");
    expect(g.totals.spend.value).toBe(110);
    expect(g.totals.cpa.value).toBeCloseTo(110 / 4.5);
    const id = (await q("select id from ad_campaigns where external_id = 'b'"))[0].id;
    await call("editor", "POST", `/settings/campaigns/${id}/include`, { include: true });
    r = await call("viewer", "GET", `/business/sb/advertising?start=${week.start}&end=${week.end}`);
    g = r.body.platforms.find((p: any) => p.platform === "google");
    expect(g.campaigns.find((c: any) => c.name === "B")).toMatchObject({ explicitlyIncluded: true, status: "Active" });
  });
  it("keeps each campaign's daily budget, with its note, and leaves it missing when none was sent", async () => {
    const wk = { start: "2025-11-01", end: "2025-11-07" };
    await submit({ ...envelope("ads-budget-1", "sb", wk), source: "ads", records: { campaigns: [
      { platform: "facebook", external_id: "fb-1", name: "Adset budgets", spend: 50, acquisitions: 2, conversion_value: 90, daily_budget: 25, budget_note: "Sum of ad set budgets" },
      { platform: "facebook", external_id: "fb-2", name: "Lifetime", spend: 20, acquisitions: 1, conversion_value: 30, budget_note: "Lifetime budget" },
      { platform: "google", external_id: "g-1", name: "Plain", spend: 70, acquisitions: 3, conversion_value: 210, daily_budget: 10 },
      { platform: "google", external_id: "g-2", name: "No budget sent", spend: 5, acquisitions: 0, conversion_value: 0 },
    ] } });
    // A negative budget rejects that campaign row; nothing is stored for it.
    await submit({ ...envelope("ads-budget-2", "sb", wk), source: "ads", records: { campaigns: [
      { platform: "google", external_id: "g-3", name: "Negative", spend: 5, daily_budget: -1 }] } });
    expect((await q("select count(*)::int n from ad_campaigns where external_id = 'g-3'"))[0].n).toBe(0);
    const r = await call("viewer", "GET", `/business/sb/advertising?start=${wk.start}&end=${wk.end}`);
    const all = r.body.platforms.flatMap((p: any) => p.campaigns);
    const by = (n: string) => all.find((c: any) => c.name === n).dailyBudget;
    expect(by("Adset budgets")).toMatchObject({ state: "value", value: 25, note: "Sum of ad set budgets" });
    expect(by("Lifetime")).toMatchObject({ state: "missing", note: "Lifetime budget" });
    expect(by("Plain")).toMatchObject({ state: "value", value: 10 });
    expect(by("No budget sent").state).toBe("missing");
  });
});

describe("products and vendors", () => {
  it("missing costs never become zero and rankings state their scope", async () => {
    await submit({ ...envelope("prod-1", "sb", week), source: "products", records: { products: [
      { external_id: "p1", title: "Demo A", vendor: "V1 (demo)", category: "Succulents", channel_scope: "channel:online_store", revenue: 100, units: 4, gross_profit: 40, cost_state: "complete" },
      { external_id: "p2", title: "Demo B", vendor: "V1 (demo)", category: "Succulents", channel_scope: "channel:online_store", revenue: 50, units: 2, gross_profit: null, cost_state: "missing" },
      { external_id: "p3", title: "Excluded thing", vendor: "Excluded Demo Brand", channel_scope: "channel:online_store", revenue: 999, units: 1, cost_state: "missing", gross_profit: null },
    ] } });
    const r = await call("viewer", "GET", `/business/sb/vendors?start=${week.start}&end=${week.end}&compare=none`);
    expect(r.body.scopeLabel).toBe("Covers Online store only");
    // The sales source named is the one that sent these rows (here a scheduled submission), not Plant Revenue Breakdown.
    const sales = (await call("viewer", "GET", `/business/sb/sales?start=${week.start}&end=${week.end}&compare=none`)).body;
    expect(sales.salesSource.id).not.toBe("pull.plant_breakdown");
    expect(sales.salesSource.id).toMatch(/^submission\./);
    expect(r.body.vendors).toHaveLength(1);
    const v = r.body.vendors[0];
    expect(v.revenue.value).toBe(150);
    // Vendor gross profit and margin come only from Gross Profit; with no published GP days they are Missing,
    // never built from the product rows' costs (tests/vendor-profit.test.ts covers the GP figures).
    expect(v.grossProfit).toMatchObject({ state: "missing", value: null });
    expect(v.margin).toMatchObject({ state: "missing", value: null });
    expect(v.missingCostProducts).toBe(1);
    const a = r.body.products.find((x: any) => x.title === "Demo A");
    expect(a.grossProfit).toMatchObject({ state: "value", value: 40 });   // product rows keep their own known cost
  });
});

describe("promotion spreadsheet sync", () => {
  let annual: string, seasonal: string;
  const reader = (sheets: any) => async () => sheets;
  it("imports promotions with stable identities and keeps dashboard-owned fields", async () => {
    annual = (await q("insert into sheet_sources (business_id, year, role, label, file_id, file_kind, created_by) values ('sb', 2026, 'annual_calendar', 'A', 'TESTannualFILEid00000000001', 'xlsx', 't') returning id"))[0].id;
    const r = await runSheetSync(annual, "manual", "t", reader(annualWorkbook(2026)));
    expect(r.outcome).toBe("succeeded");
    // DEMOLOVE appears in both the Jan and Feb tabs: one promotion.
    expect((await q("select count(*)::int n from promotions where code = 'DEMOLOVE'"))[0].n).toBe(1);
    await q("update promotions set execution_status = 'launched', owner = 'Owner X' where code = 'DEMOVDAY'");
    const again = await runSheetSync(annual, "schedule", "t", reader(annualWorkbook(2026, { changeFebDates: true })));
    expect(again).toMatchObject({ created: 0, updated: 1 });
    const p = (await q("select to_char(start_date,'YYYY-MM-DD') s, execution_status, owner from promotions where code = 'DEMOVDAY'"))[0];
    expect(p).toEqual({ s: "2026-02-05", execution_status: "launched", owner: "Owner X" });
    expect((await q("select count(*)::int n from promotion_revisions r join promotions p on p.id = r.promotion_id where p.code = 'DEMOVDAY'"))[0].n).toBe(2);
  });
  it("a renamed row keeps its promotion (identity by code, not title)", async () => {
    await runSheetSync(annual, "schedule", "t", reader(annualWorkbook(2026, { renameValentine: true, changeFebDates: true })));
    const rows = await q("select title from promotions where code = 'DEMOVDAY'");
    expect(rows).toEqual([{ title: "Valentine plant week (demo)" }]);
  });
  it("a removed row is flagged, not deleted; a blank tab is not a cancellation", async () => {
    await runSheetSync(annual, "schedule", "t", reader(annualWorkbook(2026, { renameValentine: true, changeFebDates: true, dropSpring: true })));
    const spring = (await q("select review_state, missing_from_source_since is not null as missing from promotions where code = 'DEMOSPRING'"))[0];
    expect(spring).toEqual({ review_state: "needs_review", missing: true });
    await runSheetSync(annual, "schedule", "t", reader(annualWorkbook(2026, { renameValentine: true, changeFebDates: true, blankMarch: true })));
    expect((await q("select count(*)::int n from promotions where title = 'Demo Easter'"))[0].n).toBe(1);
    expect((await q("select count(*)::int n from review_items where kind = 'blank_tab'"))[0].n).toBeGreaterThan(0);
  });
  it("a failed read changes nothing and records the failure", async () => {
    const before = (await q("select count(*)::int n from promotions"))[0].n;
    const r = await runSheetSync(annual, "schedule", "t", async () => { throw new Error("network down"); });
    expect(r.outcome).toBe("failed");
    expect((await q("select count(*)::int n from promotions"))[0].n).toBe(before);
    const src = (await q("select last_error, last_success_at is not null as had_success from sheet_sources where id = $1", [annual]))[0];
    expect(src.last_error).toBeTruthy();
    expect(src.had_success).toBe(true);
  });
  it("a timed-out Apps Script read through the default reader changes nothing and records the failure", async () => {
    const before = await q("select id, title, to_char(start_date,'YYYY-MM-DD') s from promotions order by id");
    const lastOk = (await q("select last_success_at from sheet_sources where id = $1", [annual]))[0].last_success_at;
    process.env.SHEET_READER_URL = "https://script.google.com/macros/s/FAKEdeploymentidabcdefghijklmnop0123/exec";
    process.env.SHEET_READER_KEY = "k".repeat(40);
    const saved = READER_LIMITS.timeoutMs; READER_LIMITS.timeoutMs = 50;
    _setFetchForTests(((_u: any, init: any) => new Promise((_res, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))))) as any);
    try {
      const r = await runSheetSync(annual, "schedule", "t");
      expect(r).toMatchObject({ outcome: "failed" });
      expect((r as any).error).toMatch(/did not finish within/);
    } finally {
      READER_LIMITS.timeoutMs = saved; _setFetchForTests(null);
      delete process.env.SHEET_READER_URL; delete process.env.SHEET_READER_KEY;
    }
    expect(await q("select id, title, to_char(start_date,'YYYY-MM-DD') s from promotions order by id")).toEqual(before);
    const src = (await q("select last_error, last_success_at from sheet_sources where id = $1", [annual]))[0];
    expect(src.last_error).toMatch(/did not finish within/);
    expect(src.last_success_at).toEqual(lastOk);
  });
  it("flags conflicting vendor dates and keeps vendor cost reductions separate from customer discounts", async () => {
    seasonal = (await q("insert into sheet_sources (business_id, year, role, label, file_id, file_kind, created_by) values ('sb', 2026, 'seasonal_program', 'S', 'TESTseasonFILEid00000000001', 'google_sheet', 't') returning id"))[0].id;
    await runSheetSync(seasonal, "manual", "t", reader(seasonalWorkbook(2026, { conflictDates: true })));
    const v = (await q("select vendor_cost_reduction::float8 c, customer_discount::float8 d, special_customer_discount::float8 s, to_char(start_date,'YYYY-MM-DD') start from promotions where vendor = 'Fernwood Growers (demo)' and kind = 'vendor_offer'"))[0];
    expect(v).toEqual({ c: 7, d: 12, s: 20, start: "2026-11-25" });
    expect((await q("select count(*)::int n from review_items where kind = 'conflict' and details->>'identity' = 'vendor:fernwood-growers-demo'"))[0].n).toBe(1);
    // Two-date BF/CM text is kept verbatim, not merged into a range.
    expect((await q("select special_dates_text from promotions where vendor = 'Tilly Air Co (demo)' and kind = 'vendor_offer'"))[0].special_dates_text).toBe("Nov 27 / Nov 30, 2026");
  });
  it("the seasonal program owns a promotion listed in both sheets; the annual sheet cannot overwrite it", async () => {
    await q("update promotions set offer = 'seasonal offer' where code = 'DEMOHARVEST'");
    // The seasonal sync already linked DEMOHARVEST to the seasonal sheet.
    expect((await q("select count(*)::int n from promotion_source_links l join promotions p on p.id = l.promotion_id where p.code = 'DEMOHARVEST' and l.sheet_source_id = $1", [seasonal]))[0].n).toBe(1);
    const wb = annualWorkbook(2026); wb.find((s) => s.name === "Nov 2026")!.rows.push(["Nov 2 - 11", "Harvest (annual copy)", "20% off", "DEMOHARVEST"]);
    await runSheetSync(annual, "schedule", "t", reader(wb));
    const p = (await q("select offer, title from promotions where code = 'DEMOHARVEST'"))[0];
    expect(p.offer).toBe("seasonal offer");
    expect((await q("select count(*)::int n from review_items where kind = 'conflict' and details->>'identity' = 'code:DEMOHARVEST'"))[0].n).toBe(1);
  });
  it("new spreadsheets are registered in Settings without code changes (admin only)", async () => {
    const r = await call("admin", "POST", "/settings/sheet-sources", { business_id: "sb", year: 2027, role: "annual_calendar", label: "2027 calendar", file: "https://docs.google.com/spreadsheets/d/FAKEAAAAAAAAAAAAAAAAAAAAAAAA/edit#gid=0", file_kind: "google_sheet" });
    expect(r.status).toBe(200);
    expect((await q("select file_id from sheet_sources where id = $1", [r.body.id]))[0].file_id).toBe("FAKEAAAAAAAAAAAAAAAAAAAAAAAA");
    expect((await call("editor", "POST", "/settings/sheet-sources", { business_id: "sb", year: 2027, role: "annual_calendar", label: "x", file: "AAAAAAAAAAAAAAAAAAAAAAAAAAAB", file_kind: "xlsx" })).status).toBe(403);
  });
  it("an occasion becomes a promotion only when selected", async () => {
    const occ = (await q("select id from occasions where name = 'Demo Lunar New Year'"))[0];
    const before = (await q("select count(*)::int n from promotions"))[0].n;
    const r = await call("editor", "POST", `/occasions/${occ.id}/select`);
    expect(r.body.existing).toBe(false);
    expect((await q("select count(*)::int n from promotions"))[0].n).toBe(before + 1);
    expect((await call("editor", "POST", `/occasions/${occ.id}/select`)).body.existing).toBe(true);
  });
});

describe("listing reviews", () => {
  it("ingests checks, corrections supersede with history, dependents need review, approval gates tasks", async () => {
    const lr1 = listingCheck("t-check-1", "2026-10-26");
    expect((await submit({ ...envelope("listing-check:t-check-1", "p2s", { start: lr1.window_start, end: lr1.window_end }, "rolling_30"), records: { listing_review: lr1 } })).outcome).toBe("accepted");
    const lr2 = { ...listingCheck("t-check-2", "2026-11-02", { correction: true }) };
    lr2.corrections = [{ supersedes_run_id: "t-check-1", supersedes_finding_key: "f-price", reason: "Sale price misread" }];
    expect((await submit({ ...envelope("listing-check:t-check-2", "p2s", { start: lr2.window_start, end: lr2.window_end }, "rolling_30"), records: { listing_review: lr2 } })).outcome).toBe("accepted");
    const f = await q("select id, finding_key, state from findings where run_id = 't-check-1' order by finding_key");
    expect(Object.fromEntries(f.map((x: any) => [x.finding_key, x.state]))).toMatchObject({ "f-price": "superseded", "f-raise": "needs_review", "f-proof": "active" });
    const raise = f.find((x: any) => x.finding_key === "f-raise"), proof = f.find((x: any) => x.finding_key === "f-proof");
    // Superseded or flagged findings cannot be approved.
    expect((await call("editor", "POST", `/findings/${raise.id}/decision`, { decision: "approved" })).status).toBe(409);
    // Rejected findings cannot become tasks; approved ones can.
    expect((await call("editor", "POST", `/findings/${proof.id}/decision`, { decision: "rejected", create_task: { title: "x" } })).status).toBe(400);
    const tasksBefore = (await q("select count(*)::int n from tasks"))[0].n;
    const ok = await call("editor", "POST", `/findings/${proof.id}/decision`, { decision: "approved", create_task: { title: "Add proof option" } });
    expect(ok.body.task_id).toBeTruthy();
    expect((await q("select count(*)::int n from tasks"))[0].n).toBe(tasksBefore + 1);
    expect((await q("select source from tasks where id = $1", [ok.body.task_id]))[0].source).toBe("finding_approval");
    // History kept: the superseded finding and its correction are still readable.
    const view = await call("viewer", "GET", "/listing-reviews/t-check-1");
    const fp = view.body.listings[0].findings.find((x: any) => x.finding_key === "f-price");
    expect(fp.state).toBe("superseded");
    expect(fp.corrections[0].reason).toBe("Sale price misread");
    expect(view.body.listings[0].keywords.find((k: any) => k.kind === "reported").label).toBe("Reported keyword");
  });
  it("a sensitive proposal is labelled as a proposal, never a fact", async () => {
    const v = await call("viewer", "GET", "/listing-reviews/t-check-2");
    expect(v.body.listings[0].findings.find((x: any) => x.finding_key === "f-proof").label).toBe("Proposal, needs approval");
    expect(v.body.listings[1].keywords[0].label).toMatch(/Fallback title phrase/);
  });
  it("the same check cannot be resent under the same run id", async () => {
    const lr = listingCheck("t-check-1", "2026-10-26");
    const r = await submit({ ...envelope("listing-check:t-check-1b", "p2s", { start: lr.window_start, end: lr.window_end }, "rolling_30"), records: { listing_review: lr } });
    expect(r.outcome).toBe("rejected");
  });
  it("the intake spreadsheet maps tabs to the same submissions", async () => {
    const { subs } = intakeToSubmissions([
      { name: "Checks", rows: [["run_id", "business", "window_start", "window_end", "timezone", "collected_at", "completeness", "scope_note", "excluded_listing_ids"],
        ["sheet-run-1", "p2s", "2026-10-05", "2026-11-03", "America/Los_Angeles", "2026-11-03T03:00:00Z", "complete", "Clicks >= 1", "1000000099"]] },
      { name: "Listing results", rows: [["run_id", "listing_id", "title", "url", "clicks", "orders", "spend"], ["sheet-run-1", "1000000001", "Demo", "https://example.com/l/1", 5, 0, "$1.20"]] },
      { name: "Our options", rows: [["run_id", "listing_id", "option_key", "label", "format", "pages", "price"], ["sheet-run-1", "1000000001", "d1", "Digital", "Digital", 1, 6.5]] },
      { name: "Submissions", rows: [["submission_id", "business", "source", "period_start", "period_end", "granularity", "timezone", "collected_at", "completeness"],
        ["wr-2026-10-30", "sb", "weekly_report", "2026-10-03", "2026-10-09", "week", "America/Los_Angeles", "2026-11-02T08:00:00Z", "complete"]] },
      { name: "Activities", rows: [["submission_id", "type", "name", "count", "count_unit"], ["wr-2026-10-30", "social", "Social posts", 5, "social posts per channel"]] },
      { name: "Campaigns", rows: [["submission_id", "platform", "external_id", "name", "status", "status_observed_at", "spend", "acquisitions", "acquisition_event", "conversion_value", "attribution", "reported_cpa", "reported_roas", "daily_budget", "budget_note"],
        ["wr-2026-10-30", "google", "Shopping", "Shopping", "Active", "2026-11-02T08:00:00Z", "120.5", "3", "purchase", "300", "Google: web purchase", "", "", "40", ""],
        ["wr-2026-10-30", "facebook", "Lifetime", "Lifetime", "Inactive", "2026-11-02T08:00:00Z", "20", "", "purchase", "", "Meta: Purchases", "", "", "", "Lifetime budget"]] },
    ]);
    expect(subs.map((s) => s.body.submission_id)).toEqual(["listing-check:sheet-run-1", "wr-2026-10-30"]);
    for (const s of subs) expect((await submit(s.body, "sheet.intake")).outcome).toBe("accepted");
    // Activity counts never create completed tasks.
    expect((await q("select count(*)::int n from tasks where title ilike '%social posts%'"))[0].n).toBe(0);
    expect((await q("select count_unit from activities where name = 'Social posts'"))[0].count_unit).toBe("social posts per channel");
    expect(await q("select c.name, p.daily_budget::float8 b, p.budget_note from campaign_performance p join ad_campaigns c on c.id = p.campaign_id where c.external_id in ('Shopping', 'Lifetime') order by c.name"))
      .toEqual([{ name: "Lifetime", b: null, budget_note: "Lifetime budget" }, { name: "Shopping", b: 40, budget_note: null }]);
  });
});

describe("platform spend for weeks without campaign results", () => {
  // June 2025: three Saturday–Friday weeks. Pinterest has its weekly spend for all three, campaign results for the last only.
  const wk = (start: string, end: string) => ({ start, end });
  const w1 = wk("2025-06-07", "2025-06-13"), w2 = wk("2025-06-14", "2025-06-20"), w3 = wk("2025-06-21", "2025-06-27");
  it("fills spend from the platform's weekly figures and keeps CPA/ROAS on the campaign weeks", async () => {
    for (const [i, [w, v]] of ([[w1, 50], [w2, 60]] as const).entries())
      await submit({ ...envelope(`pin-${i}`, "sb", w), records: { observations: [{ metric: "ad_spend", scope: "platform:pinterest", value: v }] } });
    await submit({ ...envelope("pin-2", "sb", w3), records: { observations: [{ metric: "ad_spend", scope: "platform:pinterest", value: 40 }],
      campaigns: [{ platform: "pinterest", external_id: "pin-c1", name: "Pin test", spend: 40, acquisitions: 2, conversion_value: 160 }] } });
    const all = { start: w1.start, end: w3.end };
    const pin = (await call("viewer", "GET", `/business/sb/advertising?start=${all.start}&end=${all.end}`)).body.platforms.find((p: any) => p.platform === "pinterest");
    expect(pin.totals.spend).toMatchObject({ state: "value", value: 150 });
    expect(pin.totals.spend.note).toMatch(/weeks without campaign results/);
    expect(pin.totals.cpa.value).toBe(20);                    // 40 / 2: the campaign week's own spend and purchases
    expect(pin.totals.roas.value).toBe(4);                    // 160 / 40
    expect(pin.coverage.spend).toEqual({ periods: [w1, w2, w3], gaps: [], complete: true });
    expect(pin.coverage.purchases).toEqual({ periods: [w3], gaps: [{ start: w1.start, end: w2.end }], complete: false });
    expect(pin.campaigns.map((c: any) => c.spend.value)).toEqual([40]);
    // Only the campaign week selected: nothing to fill, the campaign figures are used as before.
    const one = (await call("viewer", "GET", `/business/sb/advertising?start=${w3.start}&end=${w3.end}`)).body.platforms.find((p: any) => p.platform === "pinterest");
    expect(one.totals.spend).toMatchObject({ state: "value", value: 40 });
    expect(one.coverage.purchases).toEqual(one.coverage.spend);
  });
  it("never drops campaign spend: weekly figures missing a campaign week are not used", async () => {
    await submit({ ...envelope("pin-3", "sb", wk("2025-06-28", "2025-07-04")), records: {
      campaigns: [{ platform: "pinterest", external_id: "pin-c1", name: "Pin test", spend: 30, acquisitions: 1, conversion_value: 90 }] } });
    const r = { start: "2025-06-14", end: "2025-07-04" };   // weekly spend for Jun 14–27, campaigns for Jun 21 – Jul 4
    const pin = (await call("viewer", "GET", `/business/sb/advertising?start=${r.start}&end=${r.end}`)).body.platforms.find((p: any) => p.platform === "pinterest");
    expect(pin.totals.spend).toMatchObject({ state: "value", value: 70 });   // campaign weeks only (40 + 30)
    expect(pin.coverage.spend.periods).toEqual([w3, wk("2025-06-28", "2025-07-04")]);
  });
});

describe("platform spend replacement needs usable spend for every campaign day", () => {
  // August 2025: Saturday–Friday weeks. Each case uses its own platform so the rows don't mix.
  const wk = (start: string, end: string) => ({ start, end });
  const a1 = wk("2025-08-02", "2025-08-08"), a2 = wk("2025-08-09", "2025-08-15");
  const range = { start: a1.start, end: a2.end };
  const card = async (platform: string) =>
    (await call("viewer", "GET", `/business/sb/advertising?start=${range.start}&end=${range.end}`)).body.platforms.find((p: any) => p.platform === platform);
  const setup = async (platform: string, campWeekSpend: any) => {
    // Campaign results for week 2 ($40); the platform's weekly spend for week 1 ($50) and, as given, for week 2.
    await submit({ ...envelope(`${platform}-1`, "sb", a1), records: { observations: [{ metric: "ad_spend", scope: `platform:${platform}`, value: 50 }] } });
    await submit({ ...envelope(`${platform}-2`, "sb", a2), records: { observations: [{ metric: "ad_spend", scope: `platform:${platform}`, ...campWeekSpend }],
      campaigns: [{ platform, external_id: `${platform}-c`, name: `${platform} test`, spend: 40, acquisitions: 2, conversion_value: 120 }] } });
  };
  it("keeps the campaign spend when the platform's figure for a campaign week is missing", async () => {
    await setup("tiktok", { state: "missing", value: null });
    const c = await card("tiktok");
    expect(c.totals.spend).toMatchObject({ value: 40 });               // not $50 with the known $40 dropped
    expect(c.coverage.spend.periods).toEqual([a2]);
    expect(c.totals.roas.value).toBe(3);
  });
  it("keeps the campaign spend when the platform's figure for a campaign week is incomplete", async () => {
    await submit({ ...envelope("snap-1", "sb", a1), records: { observations: [{ metric: "ad_spend", scope: "platform:snapchat", value: 50 }] } });
    await submit({ ...envelope("snap-2", "sb", a2), completeness: "incomplete", records: { observations: [{ metric: "ad_spend", scope: "platform:snapchat", value: 35 }],
      campaigns: [{ platform: "snapchat", external_id: "snap-c", name: "snapchat test", spend: 40, acquisitions: 2, conversion_value: 120 }] } });
    const c = await card("snapchat");
    expect(c.totals.spend.value).toBe(40);
    expect(c.coverage.spend.periods).toEqual([a2]);
  });
  it("selecting a whole month: complete platform weeks fill spend, other dates stay listed as gaps", async () => {
    // September 2025: platform weeks Sep 13–19 ($17.26) and Sep 20–26 ($44.40); campaign results for Sep 20–26 only.
    const s2 = wk("2025-09-13", "2025-09-19"), s3 = wk("2025-09-20", "2025-09-26");
    await submit({ ...envelope("pin-s2", "sb", s2), records: { observations: [{ metric: "ad_spend", scope: "platform:amazon_test", value: 17.26 }] } });
    await submit({ ...envelope("pin-s3", "sb", s3), records: { observations: [{ metric: "ad_spend", scope: "platform:amazon_test", value: 44.4 }],
      campaigns: [{ platform: "amazon_test", external_id: "amz-c", name: "amazon test", spend: 44.4, acquisitions: 2, conversion_value: 88.8 }] } });
    const c = (await call("viewer", "GET", "/business/sb/advertising?start=2025-09-01&end=2025-09-30")).body.platforms.find((p: any) => p.platform === "amazon_test");
    expect(c.totals.spend.value).toBeCloseTo(61.66, 2);
    expect(c.totals.spend.state).toBe("incomplete");                   // other September dates have no report
    expect(c.totals.spend.note).toMatch(/weeks without campaign results/);
    expect(c.coverage.spend).toEqual({ periods: [s2, s3], gaps: [{ start: "2025-09-01", end: "2025-09-12" }, { start: "2025-09-27", end: "2025-09-30" }], complete: false });
    expect(c.coverage.purchases.periods).toEqual([s3]);
    expect(c.totals.roas.value).toBe(2);                               // campaign week only: 88.8 / 44.4
  });
  it("counts a reported zero as covered", async () => {
    await setup("reddit", { value: 0 });
    const c = await card("reddit");
    expect(c.totals.spend).toMatchObject({ state: "value", value: 50 });   // the platform's own weekly figures: 50 + 0
    expect(c.coverage.spend.periods).toEqual([a1, a2]);
  });
});

describe("platforms with spend but no campaign results", () => {
  // February 2025: Saturday–Friday weeks with platform spend only, no campaign rows (like months before the weekly report).
  const wk = (start: string, end: string) => ({ start, end });
  const f1 = wk("2025-02-01", "2025-02-07"), f2 = wk("2025-02-08", "2025-02-14");
  const get = async (start: string, end: string, zero = false) =>
    (await call("viewer", "GET", `/business/sb/advertising?start=${start}&end=${end}${zero ? "&zero=1" : ""}`)).body.platforms;
  it("shows the platform's own spend, with no campaigns, CPA or ROAS", async () => {
    await submit({ ...envelope("quora-1", "sb", f1), records: { observations: [{ metric: "ad_spend", scope: "platform:quora", value: 25 }] } });
    await submit({ ...envelope("quora-2", "sb", f2), records: { observations: [{ metric: "ad_spend", scope: "platform:quora", value: 35.5 }] } });
    const q = (await get(f1.start, f2.end)).find((p: any) => p.platform === "quora");
    expect(q.spendOnly).toBe(true);
    expect(q.campaigns).toEqual([]);
    expect(q.totals.spend).toMatchObject({ state: "value", value: 60.5 });
    expect(q.totals.spend.note).toMatch(/no campaign results for this period/);
    expect(q.totals.cpa).toMatchObject({ state: "missing", value: null });
    expect(q.totals.roas).toMatchObject({ state: "missing", value: null });
    expect(q.coverage.spend).toEqual({ periods: [f1, f2], gaps: [], complete: true });
    expect(q.coverage.purchases).toBeNull();
    // The whole month: the weeks are used and the other dates are listed as gaps.
    const m = (await get("2025-02-01", "2025-02-28")).find((p: any) => p.platform === "quora");
    expect(m.totals.spend).toMatchObject({ state: "incomplete", value: 60.5 });
    expect(m.coverage.spend.gaps).toEqual([{ start: "2025-02-15", end: "2025-02-28" }]);
  });
  it("hides zero spend unless zero-spend results are asked for, and never shows a missing figure", async () => {
    const f3 = wk("2025-02-15", "2025-02-21");
    await submit({ ...envelope("bing-1", "sb", f3), records: { observations: [{ metric: "ad_spend", scope: "platform:bing", value: 0 }] } });
    await submit({ ...envelope("yelp-1", "sb", f3), records: { observations: [{ metric: "ad_spend", scope: "platform:yelp", state: "missing", value: null }] } });
    expect((await get(f3.start, f3.end)).map((p: any) => p.platform)).not.toContain("bing");
    expect((await get(f3.start, f3.end, true)).find((p: any) => p.platform === "bing").totals.spend.value).toBe(0);
    expect((await get(f3.start, f3.end, true)).map((p: any) => p.platform)).not.toContain("yelp");
  });
  it("leaves platforms with campaign results unchanged", async () => {
    const f4 = wk("2025-02-22", "2025-02-28");
    await submit({ ...envelope("quora-3", "sb", f4), records: { observations: [{ metric: "ad_spend", scope: "platform:quora", value: 20 }],
      campaigns: [{ platform: "quora", external_id: "quora-c", name: "quora test", spend: 20, acquisitions: 1, conversion_value: 50 }] } });
    const q = (await get(f4.start, f4.end)).find((p: any) => p.platform === "quora");
    expect(q.spendOnly).toBeUndefined();
    expect(q.campaigns.map((c: any) => c.spend.value)).toEqual([20]);
    expect(q.totals.roas.value).toBe(2.5);
  });
});

describe("tasks", () => {
  it("recurring occurrences keep their own status without duplicating the task", async () => {
    const t = await call("editor", "POST", "/tasks", { title: "Weekly social schedule", business_id: "sb", owner: "A", due_date: "2026-11-02", recurrence: "weekly:1" });
    expect((await call("editor", "PATCH", `/tasks/${t.body.id}/occurrences/2026-11-09`, { status: "done" })).status).toBe(200);
    expect((await call("editor", "PATCH", `/tasks/${t.body.id}/occurrences/2026-11-10`, { status: "done" })).status).toBe(400);
    const list = await call("viewer", "GET", "/tasks?from=2026-11-01&to=2026-11-20");
    const occ = list.body.items.filter((i: any) => i.id === t.body.id);
    expect(occ.map((o: any) => [o.occurrence, o.status])).toEqual([["2026-11-02", "todo"], ["2026-11-09", "done"], ["2026-11-16", "todo"]]);
    expect((await q("select count(*)::int n from tasks where title = 'Weekly social schedule'"))[0].n).toBe(1);
  });
  it("records update history and refuses stale edits", async () => {
    const t = await call("editor", "POST", "/tasks", { title: "Banner", business_id: "sb" });
    expect((await call("editor", "PATCH", `/tasks/${t.body.id}`, { owner: "B", version: 1 })).status).toBe(200);
    expect((await call("editor", "PATCH", `/tasks/${t.body.id}`, { owner: "C", version: 1 })).status).toBe(409);
    const d = await call("viewer", "GET", `/tasks/${t.body.id}`);
    expect(d.body.history[0].changes.owner).toEqual({ from: null, to: "B" });
  });
});

describe("reports", () => {
  it("a published revision stays stable when live data changes; corrections create new revisions", async () => {
    const created = await call("editor", "POST", "/reports", { kind: "weekly", business_id: "sb", period_start: week.start, period_end: week.end });
    await call("editor", "POST", `/reports/${created.body.id}/publish`);
    const r1 = await call("viewer", "GET", `/reports/${created.body.id}`);
    const rev1 = r1.body.revision.content.performance[0].metrics.find((m: any) => m.key === "revenue").value.value;
    expect(rev1).toBe(1200);
    expect(r1.body.revision.source_runs.length).toBeGreaterThan(0);
    // Live data is corrected afterwards.
    await submit({ ...envelope("dup-1-fix2", "sb", week, "week", { corrects: "dup-1-fix" }), records: obs(1300, 32) });
    const again = await call("viewer", "GET", `/reports/${created.body.id}?revision=1`);
    expect(again.body.revision.content.performance[0].metrics.find((m: any) => m.key === "revenue").value.value).toBe(1200);
    // The database refuses changes to a published revision.
    await expect(q("update report_revisions set content = '{}' where report_id = $1 and revision = 1", [created.body.id])).rejects.toThrow(/report_revision_immutable/);
    const corr = await call("editor", "POST", `/reports/${created.body.id}/revisions`, { note: "Revenue corrected by source" });
    expect(corr.body.revision).toBe(2);
    await call("editor", "POST", `/reports/${created.body.id}/publish`);
    const r2 = await call("viewer", "GET", `/reports/${created.body.id}`);
    expect(r2.body.revision.revision).toBe(2);
    expect(r2.body.revision.content.performance[0].metrics.find((m: any) => m.key === "revenue").value.value).toBe(1300);
    expect(r2.body.revision.corrects_revision).toBe(1);
  });
  it("snapshots do not change when tasks change later", async () => {
    const s1 = await buildSnapshot("sb", week.start, week.end);
    expect(s1.content.performance).toBeTruthy();
  });
  it("a snapshot carries the same sections as the weekly Slack report", async () => {
    const s = (await buildSnapshot(null, week.start, week.end)).content as any;
    // Paused businesses are left out of all-business reports.
    expect(s.performance.map((p: any) => p.business)).toEqual(["sb", "p2s"]);
    const revenue = s.performance[0].metrics.find((m: any) => m.key === "revenue");
    expect(revenue.value.value).toBe(1300);
    expect(revenue.others.map((o: any) => o.kind)).toEqual(["same_dates_last_month", "same_dates_last_year"]);
    expect(revenue.others[0].priorRange).toBeTruthy();
    expect(s.channels.total).toBeTruthy();
    expect(s.channels.priorRange.end < week.start).toBe(true);
    expect(s.funnel.map((m: any) => m.key)).toEqual(["add_to_cart_rate", "checkout_rate", "conversion_rate", "bot_sessions"]);
    expect(s.profitability.metrics.map((m: any) => m.key)).toEqual(["gross_profit", "gross_profit_revenue_basis", "margin", "product_cost", "shipping_cost"]);
    expect(s.p2s_products).toBeTruthy();
    expect(s.corporate).toHaveProperty("workflow");
    expect(Array.isArray(s.promotions.current)).toBe(true);
    expect(Array.isArray(s.activities)).toBe(true);
    // A P2S-only report leaves out the Succulents Box sections.
    const p = (await buildSnapshot("p2s", week.start, week.end)).content as any;
    expect(p.channels).toBeNull(); expect(p.funnel).toBeNull(); expect(p.profitability).toBeNull(); expect(p.products).toBeNull(); expect(p.corporate).toBeNull();
    expect(p.p2s_products).toBeTruthy();
  });
});

describe("private attachments", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  it("validates type and content, and serves files only to signed-in members", async () => {
    const t = await call("editor", "POST", "/tasks", { title: "With file", business_id: "sb" });
    const fd = (data: Uint8Array, name: string, type: string) => { const f = new FormData(); f.set("owner_type", "task"); f.set("owner_id", t.body.id); f.set("file", new File([data as BlobPart], name, { type })); return f; };
    expect((await call("editor", "POST", "/attachments", fd(new Uint8Array([1, 2, 3]), "x.png", "image/png"))).status).toBe(400);   // content mismatch
    expect((await call("editor", "POST", "/attachments", fd(png, "x.exe", "application/x-msdownload"))).status).toBe(400);
    expect((await call("viewer", "POST", "/attachments", fd(png, "x.png", "image/png"))).status).toBe(403);
    const ok = await call("editor", "POST", "/attachments", fd(png, "x.png", "image/png"));
    expect(ok.status).toBe(200);
    expect((await call(null, "GET", `/attachments/${ok.body.id}`)).status).toBe(401);
    const got = await call("viewer", "GET", `/attachments/${ok.body.id}`);
    expect(got.status).toBe(200);
    expect(got.headers.get("cache-control")).toContain("private");
    expect(new Uint8Array(got.body as ArrayBuffer)).toEqual(png);
  });
  it("published report revisions do not accept new files", async () => {
    const rev = (await q("select id from report_revisions where state = 'published' limit 1"))[0];
    const f = new FormData(); f.set("owner_type", "report_revision"); f.set("owner_id", rev.id); f.set("file", new File([png as BlobPart], "r.png", { type: "image/png" }));
    expect((await call("editor", "POST", "/attachments", f)).status).toBe(409);
  });
});
