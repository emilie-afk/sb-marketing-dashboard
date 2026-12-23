// Gift sales: collection → checks → storage → classification → report section → displayed report.
// Synthetic orders, ids, channels and figures only. The order patterns mirror cases reconciled against Shopify:
// an order-level discount code allocated to lines, an order edit (reversal + new line with 0 ordered), a partial return
// dated when it happened, a mixed basket with a service line, a corporate marketplace order, a custom line with no
// variant, two lines of one variant (already summed by Shopify's grouping) and an order with two shipping lines.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { freshDb, call, q, closePool } from "./helpers";
import { app } from "./helpers";
import {
  checkBatch, parseOrderLines, parseDayTotals, reconcile, parseDay, parseNumber, giftSalesSection, checkSettings, classifyLine,
  MEASURES, type CatalogAt, type CatalogVariant, type OrderLine,
} from "../shared/giftSales";
import { giftSalesFor, catalogAt, ensureClassificationRevision } from "../server/giftSales/store";
import { checkWeeklyReports } from "../server/weeklyReport";
import { buildSnapshot } from "../server/routes/reports";
import { GiftSalesBlock } from "../src/pages/Reports";
import { fingerprintOf } from "../server/weeklyReport";

// ---------------------------------------------------------------- synthetic export builder
type Row = { day: string; order: string; channel: string; type: string; product?: string | null; variant?: string | null; sku?: string | null;
  ordered?: number; reversed?: number; items?: number; gross?: number; disc?: number; rev?: number; ship?: number; tax?: number; extra?: number };
const LINE_HEADER = ["Day", "Order name", "Sales channel", "Line type", "Product ID", "Product variant ID", "Product variant SKU",
  "Quantity ordered", "Reversed quantity", "Net items sold", "Gross sales", "Discounts", "Sales reversals", "Net sales", "Shipping charges", "Taxes", "Total sales"];
const TOTAL_HEADER = ["Day", "Sales channel", ...LINE_HEADER.slice(7)];
const q2 = (s: string) => `"${s.replace(/"/g, '""')}"`;
const r2 = (n: number) => Math.round(n * 100) / 100;
const vals = (r: Row) => {
  const gross = r.gross ?? 0, disc = r.disc ?? 0, rev = r.rev ?? 0, net = r2(gross + disc + rev), ship = r.ship ?? 0, tax = r.tax ?? 0;
  return [r.ordered ?? 0, r.reversed ?? 0, r.items ?? 0, gross, disc, rev, net, ship, tax, r2(net + ship + tax + (r.extra ?? 0))];
};
function linesCsv(rows: Row[], opts: { totalLine?: boolean } = {}) {
  const out = [LINE_HEADER.map(q2).join(",")];
  for (const r of rows) out.push([r.day, q2(r.order), q2(r.channel), q2(r.type), r.product ?? "", r.variant ?? "", r.sku === undefined ? "" : r.sku === null ? "" : q2(r.sku), ...vals(r)].join(","));
  if (opts.totalLine) { const t = sums(rows); out.push(["", "", "", "", "", "", "", ...t].join(",")); }
  return out.join("\n") + "\n";
}
function sums(rows: Row[]) { const s = new Array(10).fill(0); for (const r of rows) vals(r).forEach((v, i) => (s[i] = r2(s[i] + v))); return s; }
/** Day totals as Shopify's daily series lists them: every day of the period, by channel, or one zero row without a
 *  channel for a day without sales; then the period total, labelled with the range. */
function totalsCsv(rows: Row[], period = P, zeroChannel = "") {
  const g = new Map<string, Row[]>();
  for (const r of rows) { const k = `${r.day}|${r.channel}`; g.set(k, [...(g.get(k) ?? []), r]); }
  const out = [TOTAL_HEADER.map(q2).join(",")];
  for (let d = period.start; d <= period.end; d = new Date(Date.parse(d + "T00:00:00Z") + 86400000).toISOString().slice(0, 10)) {
    const keys = [...g.keys()].filter((k) => k.startsWith(d + "|")).sort();
    if (!keys.length) out.push([d, zeroChannel ? q2(zeroChannel) : "", ...new Array(10).fill(0)].join(","));
    for (const k of keys) out.push([d, q2(k.split("|")[1]), ...sums(g.get(k)!)].join(","));
  }
  out.push([q2("Mar 2 – 8, 2026"), "", ...sums(rows.filter((r) => r.day >= period.start && r.day <= period.end))].join(","));
  return out.join("\n") + "\n";
}

const MKT = "Gift Marketplace A", MKT2 = "Gift Marketplace B";
const P = { start: "2026-03-02", end: "2026-03-08" };
// Catalog (synthetic ids): 9101 corporate pot (two variants), 9201 standard gift, 9202 standard (SKU unique),
// 9301 non-gift add-on, 9401 waiting for review, 9001 a service product (shipping protection).
const ROWS: Row[] = [
  // #900101 — order-level 10% code allocated to both lines; service line; pot edited to another variant the next day.
  { day: "2026-03-02", order: "#900101", channel: "Online Store", type: "Product", product: "9001", variant: "90011", sku: "SVC-PROTECT", ordered: 1, items: 1, gross: 5.00, disc: -0.50 },
  { day: "2026-03-02", order: "#900101", channel: "Online Store", type: "Product", product: "9101", variant: "91011", sku: "CORP-POT-20", ordered: 1, items: 1, gross: 200.00, disc: -20.00 },
  { day: "2026-03-02", order: "#900101", channel: "Online Store", type: "Shipping", ship: 90.00 },
  { day: "2026-03-03", order: "#900101", channel: "Online Store", type: "Product", product: "9101", variant: "91012", sku: "CORP-POT-20-S", ordered: 0, items: 1, gross: 250.00, disc: -25.00 },
  { day: "2026-03-03", order: "#900101", channel: "Online Store", type: "Product", product: "9101", variant: "91011", sku: "CORP-POT-20", reversed: -1, items: -1, rev: -180.00 },
  // #900102 — product discount, then a partial return dated when it happened (plus Shopify's zero adjustment row).
  { day: "2026-03-04", order: "#900102", channel: "Online Store", type: "Product", product: "9201", variant: "92011", sku: "GIFT-KIT-10", ordered: 2, items: 2, gross: 150.00, disc: -25.50 },
  { day: "2026-03-04", order: "#900102", channel: "Online Store", type: "Product", product: "9301", variant: "93011", sku: "ADDON-1", ordered: 2, items: 2, gross: 10.00 },
  { day: "2026-03-04", order: "#900102", channel: "Online Store", type: "Shipping", ship: 30.00 },
  { day: "2026-03-07", order: "#900102", channel: "Online Store", type: "Product", product: "9301", variant: "93011", sku: "ADDON-1", reversed: -2, items: -2, rev: -10.00 },
  { day: "2026-03-07", order: "#900102", channel: "Online Store", type: "Sale adjustment" },
  // #900103 — corporate marketplace order; line matched by unique SKU only (no variant id on the line).
  { day: "2026-03-05", order: "#900103", channel: MKT, type: "Product", product: "9202", variant: null, sku: "GIFT-HEART-L", ordered: 1, items: 1, gross: 100.00 },
  { day: "2026-03-05", order: "#900103", channel: MKT, type: "Shipping", ship: 12.00 },
  // #900104 — draft order: custom line with no variant, and two lines of a review-pending variant summed by Shopify.
  { day: "2026-03-05", order: "#900104", channel: "Draft Orders", type: "Product", ordered: 2, items: 2, gross: 60.00 },
  { day: "2026-03-05", order: "#900104", channel: "Draft Orders", type: "Product", product: "9401", variant: "94011", sku: "AIR-V", ordered: 3, items: 3, gross: 24.00, tax: 8.00 },
  // #900105 — Amazon via Sellbrite: left out, as in the main report.
  { day: "2026-03-06", order: "#900105", channel: "Sellbrite", type: "Product", product: "9201", variant: "92011", sku: "GIFT-KIT-10", ordered: 1, items: 1, gross: 75.00 },
  // #900106 — two shipping lines (Shopify sums them in one Shipping row); a second marketplace awaiting verification.
  { day: "2026-03-06", order: "#900106", channel: MKT2, type: "Product", product: "9201", variant: "92011", sku: "GIFT-KIT-10", ordered: 1, items: 1, gross: 75.00, disc: -7.50 },
  { day: "2026-03-06", order: "#900106", channel: MKT2, type: "Shipping", ship: 33.00 },
];

const v = (variant_id: string, product_id: string, revenue_group: any, sku: string | null, sku_unique = !!sku, needs_review = false, title = `Product ${product_id}`): CatalogVariant =>
  ({ variant_id, product_id, revenue_group, needs_review, sku, sku_unique, title });
const CATALOG: CatalogVariant[] = [
  v("90011", "9001", "non_gift", "SVC-PROTECT"),
  v("91011", "9101", "corporate_gift", "CORP-POT-20", true, false, "Corporate favor pot – 20"), v("91012", "9101", "corporate_gift", "CORP-POT-20-S", true, false, "Corporate favor pot – 20 with succulent"),
  v("92011", "9201", "standard_gift", "GIFT-KIT-10", true, false, "Gift kit"), v("92021", "9202", "standard_gift", "GIFT-HEART-L", true, false, "Heart gift large"),
  v("93011", "9301", "non_gift", "ADDON-1"), v("94011", "9401", "unclassified", "AIR-V", true, true),
];
async function seedCatalog(version: number, list: CatalogVariant[], reason = "seed") {
  await q("insert into gift_class_versions (version, actor, reason, changed_variants) values ($1,'test',$2,$3)", [version, reason, list.length]);
  for (const x of list) await q("insert into gift_class_variant_history (variant_id, version, product_id, effective, match) values ($1,$2,$3,$4,$5)",
    [x.variant_id, version, x.product_id, JSON.stringify({ revenue_group: x.revenue_group, needs_review: x.needs_review }),
      JSON.stringify({ sku: x.sku, sku_unique: x.sku_unique, product_title: x.title, variant_title: "Default Title" })]);
}
const SECRET = "gift-sales-test-secret-0123456789abcdef";
async function post(body: unknown, path = "/gift-sales/v1/batches", secret = SECRET) {
  const r = await app(new Request(`http://localhost/api${path}`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
  return { status: r.status, body: await r.json() };
}
type Extra = Partial<{ run_id: string; period: { start: string; end: string }; collected_at: string; lines_csv: string; day_totals_csv: string; timezone: string; currency: string }>;
const batch = (rows: Row[], extra: Extra = {}) => {
  const period = extra.period ?? P;
  const inP = rows.filter((r) => r.day >= period.start && r.day <= period.end);
  return { schema_version: 1, run_id: "gsx_test_1", period, timezone: "America/Los_Angeles", currency: "USD", collected_at: "2026-03-09T10:00:00Z",
    lines_csv: linesCsv(inP, { totalLine: true }), day_totals_csv: totalsCsv(inP, period), ...extra };
};
/** A collection time later than anything already recorded (exceptions are stamped with the server's clock). */
let tick = 0;
const fresh = () => new Date(Date.now() + 60_000 + ++tick * 1000).toISOString();
async function settings(body: unknown) { return call("admin", "POST", "/gift-sales/settings", body); }
const SETTINGS = { excluded_channels: ["Sellbrite", "Faire: Sell Wholesale"], service_product_ids: ["9001"],
  corporate_channels: [{ channel: MKT, label: "Marketplace A", verified_on: "2026-03-01", verification_note: "Order list reconciled" }, { channel: MKT2, label: "Marketplace B", verified_on: null }], stale_after_days: 2 };

// ---------------------------------------------------------------- pure checks
describe("parsing and reconciliation (pure)", () => {
  it("reads Shopify's day and number formats and refuses anything else", () => {
    expect(parseDay("2026-03-02")).toBe("2026-03-02");
    expect(parseDay("Mar 2, 2026")).toBe("2026-03-02");
    expect(parseDay("2026-03-02T00:00:00-08:00")).toBe("2026-03-02");
    expect(parseDay("02/03/2026")).toBeNull();
    expect(parseNumber("-1,234.50")).toBe(-1234.5);
    expect(parseNumber("$12.00")).toBe(12);
    expect(parseNumber("")).toBeNull();
    expect(parseNumber("n/a")).toBeNull();
  });

  it("accepts the synthetic week: every day × channel reconciles and both files' own total lines agree", () => {
    const c = checkBatch({ linesCsv: linesCsv(ROWS, { totalLine: true }), dayTotalsCsv: totalsCsv(ROWS), period: P });
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(c.lines).toHaveLength(ROWS.length);
    expect(c.reconciliation.days).toEqual(["2026-03-02", "2026-03-03", "2026-03-04", "2026-03-05", "2026-03-06", "2026-03-07"]);
    // Order #900101: product lines net to subtotal minus the order-level code (255.00 − 25.50), shipping on its own row.
    const o = c.lines.filter((l) => l.order_name === "#900101" && l.line_type === "product");
    expect(r2(o.reduce((a, l) => a + l.net, 0))).toBe(229.5);
    // The edit: a line with nothing ordered still sells one item; the replaced variant is a reversal, not a return.
    const edit = c.lines.find((l) => l.variant_id === "91012")!;
    expect([edit.qty_ordered, edit.net_items, edit.net]).toEqual([0, 1, 225]);
    // #900102: products + shipping after the refund = 154.50, the refund on its own day.
    const p102 = c.lines.filter((l) => l.order_name === "#900102");
    expect(r2(p102.reduce((a, l) => a + l.total, 0))).toBe(154.5);
    expect(p102.find((l) => l.qty_reversed === -2)!.day).toBe("2026-03-07");
  });

  it("needs evidence for every day: header-only and short day totals are refused; a listed zero day is accepted", () => {
    const headerOnly = TOTAL_HEADER.map(q2).join(",") + "\n";
    expect(checkBatch({ linesCsv: LINE_HEADER.map(q2).join(",") + "\n", dayTotalsCsv: headerOnly, period: P }).ok).toBe(false);
    const oneDay = ROWS.filter((r) => r.day === "2026-03-02");
    const short = checkBatch({ linesCsv: linesCsv(oneDay), dayTotalsCsv: totalsCsv(oneDay, { start: "2026-03-02", end: "2026-03-02" }), period: P });
    expect(short.ok ? "" : short.problems.join(" ")).toMatch(/no row for 6 days \(2026-03-03 … 2026-03-08\)/);
    // 2026-03-08 has no sales: Shopify's daily series lists it as a zero row (no channel, or "None").
    for (const zeroChannel of ["", "None"]) expect(checkBatch({ linesCsv: linesCsv(ROWS), dayTotalsCsv: totalsCsv(ROWS, P, zeroChannel), period: P }).ok).toBe(true);
    // A zero row cannot carry sales.
    const fake = totalsCsv(ROWS).replace(/2026-03-08,,0,0,0,0,0,0,0,0,0,0/, "2026-03-08,,1,0,1,5,0,0,5,0,0,5");
    expect(checkBatch({ linesCsv: linesCsv(ROWS), dayTotalsCsv: fake, period: P }).ok).toBe(false);
  });

  it("refuses a dropped row, a duplicated row, a malformed number, a cut-off file, a customer column and a file at the query limit", () => {
    const good = { dayTotalsCsv: totalsCsv(ROWS), period: P };
    const dropped = checkBatch({ ...good, linesCsv: linesCsv(ROWS.filter((_, i) => i !== 6)) });
    expect(dropped.ok ? "" : dropped.problems.join(" ")).toMatch(/Online Store on 2026-03-04: .* adds up to/);
    const dupe = checkBatch({ ...good, linesCsv: linesCsv([...ROWS, ROWS[1]]) });
    expect(dupe.ok ? "" : dupe.problems.join(" ")).toMatch(/same line twice/);
    const bad = checkBatch({ ...good, linesCsv: linesCsv(ROWS).replace(",200,-20,", ",200x,-20,") });
    expect(bad.ok ? "" : bad.problems.join(" ")).toMatch(/not a number/);
    const text = linesCsv(ROWS);
    expect(checkBatch({ ...good, linesCsv: text.slice(0, text.indexOf("#900104") + 3) }).ok).toBe(false);
    const leak = checkBatch({ ...good, linesCsv: linesCsv(ROWS).replace('"Order name"', '"Customer email"') });
    expect(leak.ok ? "" : leak.problems.join(" ")).toMatch(/customer-looking/);
    const l = parseOrderLines(linesCsv(ROWS), P), t = parseDayTotals(totalsCsv(ROWS), P);
    if (!l.ok || !t.ok) throw new Error("fixture");
    expect(reconcile(l, t, { rowLimit: ROWS.length }).problems.join(" ")).toMatch(/query limit/);
  });

  it("refuses a file whose own total line disagrees with its rows (a missing page)", () => {
    const lines = linesCsv(ROWS, { totalLine: true }).split("\n");
    const missingPage = [lines[0], ...lines.slice(3)].join("\n");
    const c = checkBatch({ linesCsv: missingPage, dayTotalsCsv: totalsCsv(ROWS.slice(2)), period: P });
    expect(c.ok ? "" : c.problems.join(" ")).toMatch(/own total line/);
  });

  it("refuses rows outside the period and rows that break Shopify's net = gross + discounts + reversals", () => {
    const out = checkBatch({ linesCsv: linesCsv(ROWS), dayTotalsCsv: totalsCsv(ROWS), period: { start: "2026-03-03", end: "2026-03-08" } });
    expect(out.ok ? "" : out.problems.join(" ")).toMatch(/outside/);
    const c = checkBatch({ linesCsv: linesCsv(ROWS).replace(",200,-20,0,180,", ",200,-20,0,188,"), dayTotalsCsv: totalsCsv(ROWS), period: P });
    expect(c.ok ? "" : c.problems.join(" ")).toMatch(/net sales 188/);
  });

  it("classifies by variant id, by SKU only when unique, never by title; uncertain products stay Unclassified", () => {
    const cat: CatalogAt = { version: 1, byVariant: new Map(CATALOG.map((x) => [x.variant_id, x])), bySku: new Map(CATALOG.filter((x) => x.sku_unique).map((x) => [x.sku!, x])) };
    const s = checkSettings(SETTINGS); if (!s.ok) throw new Error(s.problems.join());
    const line = (o: Partial<OrderLine>): OrderLine => ({ ...Object.fromEntries(MEASURES.map((m) => [m, 0])) as any, day: "2026-03-02", order_name: "#1", sales_channel: "Online Store",
      line_type: "product", line_type_raw: "Product", product_id: null, variant_id: null, sku: null, ...o });
    expect(classifyLine(line({ variant_id: "91011" }), cat, s.value)).toMatchObject({ kind: "classified", group: "corporate_gift", match: "variant" });
    expect(classifyLine(line({ sku: "GIFT-HEART-L" }), cat, s.value)).toMatchObject({ kind: "classified", match: "sku" });
    expect(classifyLine(line({ sku: "GIFT-HEART-L" }), { ...cat, bySku: new Map() }, s.value)).toMatchObject({ kind: "unclassified", reason: "not_in_catalog" });
    expect(classifyLine(line({}), cat, s.value)).toMatchObject({ kind: "unclassified", reason: "no_variant" });
    expect(classifyLine(line({ variant_id: "94011" }), cat, s.value)).toMatchObject({ kind: "unclassified", reason: "awaiting_review" });
    expect(classifyLine(line({ product_id: "9001", variant_id: "90011" }), cat, s.value)).toEqual({ kind: "service" });
    expect(classifyLine(line({ sales_channel: "Sellbrite", variant_id: "91011" }), cat, s.value)).toEqual({ kind: "excluded_channel" });
  });

  it("settings refuse an excluded channel as a corporate channel and bad verification dates", () => {
    expect(checkSettings({ ...SETTINGS, corporate_channels: [{ channel: "Sellbrite", label: "x", verified_on: null }] }).ok).toBe(false);
    expect(checkSettings({ ...SETTINGS, corporate_channels: [{ channel: MKT, label: "x", verified_on: "yesterday" }] }).ok).toBe(false);
    expect(checkSettings({}).ok).toBe(true);
  });

  it("coverage is unavailable when returns would make a percentage misleading", () => {
    const s = checkSettings(SETTINGS); if (!s.ok) throw new Error();
    const cat: CatalogAt = { version: 1, byVariant: new Map(CATALOG.map((x) => [x.variant_id, x])), bySku: new Map() };
    const mk = (o: Partial<OrderLine>) => ({ ...Object.fromEntries(MEASURES.map((m) => [m, 0])) as any, day: "2026-03-02", order_name: "#1", sales_channel: "Online Store",
      line_type: "product" as const, line_type_raw: "Product", product_id: "9201", variant_id: "92011", sku: null, ...o });
    const g = giftSalesSection({ range: { start: "2026-03-02", end: "2026-03-02" }, coveredDays: ["2026-03-02"], firstSaleDay: new Map(), catalog: cat, classification: null,
      settings: s.value, lastUpdate: null, exceptions: [],
      lines: [mk({ gross: 10, net: 10, qty_ordered: 1, net_items: 1 }), mk({ order_name: "#2", reversals: -100, net: -100, qty_reversed: -1, net_items: -1 })] });
    expect(g.coverage).toMatchObject({ share: null });
    expect(g.coverage!.note).toMatch(/misleading/);
  });
});

// ---------------------------------------------------------------- the full path
describe("collection to displayed report", () => {
  beforeAll(async () => { await freshDb(); process.env.GIFT_SALES_INGEST_SECRET = SECRET; });
  afterAll(async () => { delete process.env.GIFT_SALES_INGEST_SECRET; await closePool(); });
  beforeEach(async () => {
    await q("truncate gift_sales_lines, gift_sales_day_history, gift_sales_days, gift_sales_class_revisions, gift_sales_changes, gift_sales_exceptions, gift_sales_batches restart identity cascade");
    await q("truncate gift_class_variant_history, gift_class_versions cascade");
    await q("update source_connections set config = '{}', status = 'not_configured', last_error = null, last_success_at = null where id = 'shopify.gift_sales'");
    await seedCatalog(1, CATALOG);
    expect((await settings(SETTINGS)).status).toBe(200);
  });
  const g = (range = P, now = new Date("2026-03-09T12:00:00Z")) => giftSalesFor(range, now);
  const grp = (s: any, k: string) => s.groups.find((x: any) => x.group === k);

  it("needs its own credential; sessions and wrong secrets are refused", async () => {
    expect((await post(batch(ROWS), "/gift-sales/v1/batches", "x".repeat(40))).status).toBe(401);
    expect((await call("admin", "POST", "/gift-sales/v1/batches", batch(ROWS))).status).toBe(401);
    expect((await call("viewer", "POST", "/gift-sales/settings", SETTINGS)).status).toBe(403);
  });

  it("stores a reconciled week and reports it end to end", async () => {
    const r = await post(batch(ROWS));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ outcome: "accepted", rows: ROWS.length });
    expect(r.body.days).toHaveLength(7);
    const s = await g();
    expect(s.status).toBe("complete");
    // Corporate pot: 180 sold, replaced the next day (−180) by 225 → 225, one net unit.
    expect(grp(s, "corporate_gift")).toMatchObject({ net: 225, units_ordered: 1, units_reversed: 1, net_units: 1 });
    // Standard: gift kit 124.50 + heart 100 (by unique SKU) + marketplace B 67.50; Sellbrite left out.
    expect(grp(s, "standard_gift").net).toBe(292);
    expect(grp(s, "non_gift")).toMatchObject({ net: 0, units_ordered: 2, units_reversed: 2, net_units: 0 });
    expect(grp(s, "unclassified").net).toBe(84);
    expect(s.unclassified!.map((u: any) => [u.reason, u.net])).toEqual([["no_variant", 60], ["awaiting_review", 24]]);
    expect(s.excluded!.service_lines.net).toBe(4.5);
    expect(s.excluded!.channels).toEqual([{ channel: "Sellbrite", total_sales: 75 }]);
    expect(s.coverage).toMatchObject({ product_net: 601, classified_net: 517 });
    expect(s.corporate).toMatchObject({ orders: 1, gift_product_net: 100, order_product_net: 100, order_shipping: 12, order_total: 112 });
    expect(s.corporate!.pending_verification).toEqual([{ label: "Marketplace B", orders: 1, product_net: 67.5 }]);
    // A corporate gift product bought on the website (#900101) does not make that order corporate.
    expect(s.top_products!.map((p: any) => [p.title, p.group, p.net])).toEqual([
      ["Corporate favor pot – 20 with succulent", "corporate_gift", 225], ["Gift kit", "standard_gift", 192], ["Heart gift large", "standard_gift", 100],
      ["Corporate favor pot – 20", "corporate_gift", 0]]);
    expect(s.classification).toMatchObject({ revision: 1, catalog_version: 1 });
    // Displayed report: the weekly snapshot carries the section and the report page renders it.
    const snap = await buildSnapshot(null, P.start, P.end);
    expect(snap.content.gift_sales).toEqual(await giftSalesFor(P));
    const html = renderToStaticMarkup(h(GiftSalesBlock, { g: snap.content.gift_sales }));
    expect(html).toContain("Gift products and corporate orders");
    expect(html).toContain("$225.00");
    expect(html).toContain("Marketplace B 1 order(s), $67.50 product revenue");
    expect(html).toContain("Revenue group waiting for review $24.00");
    expect(html).toContain("Classified with Gift Catalog version 1");
    expect(html).not.toContain("Missing days");
  });

  it("a header-only or one-day upload for a week is refused and never replaces stored days with zero", async () => {
    await post(batch(ROWS));
    const before = await g();
    const headerOnly = await post(batch([], { lines_csv: LINE_HEADER.map(q2).join(",") + "\n", day_totals_csv: TOTAL_HEADER.map(q2).join(",") + "\n", collected_at: fresh() }));
    expect(headerOnly.status).toBe(422);
    const oneDay = ROWS.filter((r) => r.day === "2026-03-02");
    const short = await post(batch(oneDay, { collected_at: fresh(), day_totals_csv: totalsCsv(oneDay, { start: "2026-03-02", end: "2026-03-02" }) }));
    expect(short.status).toBe(422);
    expect(short.body.problems[0]).toMatch(/no row for 6 days/);
    expect((await g()).groups).toEqual(before.groups);
    // A day still in progress is not a finished day.
    expect((await post(batch(ROWS, { collected_at: "2026-03-08T20:00:00Z" }))).body.problems[0]).toMatch(/before the day it was collected/);
  });

  it("a genuine zero-sales day is stored as covered (zero), not missing", async () => {
    const day = { start: "2026-03-08", end: "2026-03-08" };
    const r = await post(batch([], { period: day }));
    expect(r.body.outcome).toBe("accepted");
    const s = await g(day);
    expect(s.status).toBe("complete");
    expect(grp(s, "standard_gift").net).toBe(0);
  });

  it("compares a re-read with the data that owns the days now: $10 → $20 → $10 ends at $10", async () => {
    const day = { start: "2026-03-05", end: "2026-03-05" };
    const sale = (gross: number): Row[] => [{ day: "2026-03-05", order: "#900200", channel: "Online Store", type: "Product", product: "9201", variant: "92011", sku: "GIFT-KIT-10", ordered: 1, items: 1, gross }];
    expect((await post(batch(sale(10), { period: day, collected_at: "2026-03-09T10:00:00Z" }))).body.outcome).toBe("accepted");
    expect((await post(batch(sale(20), { period: day, collected_at: "2026-03-10T10:00:00Z" }))).body.outcome).toBe("accepted");
    expect(grp(await g(day), "standard_gift").net).toBe(20);
    expect((await post(batch(sale(10), { period: day, collected_at: "2026-03-11T10:00:00Z" }))).body.outcome).toBe("accepted");
    expect(grp(await g(day), "standard_gift").net).toBe(10);
    // The same content again only confirms it; an older collection retried late changes nothing.
    expect((await post(batch(sale(10), { period: day, collected_at: "2026-03-12T10:00:00Z" }))).body.outcome).toBe("unchanged");
    expect((await post(batch(sale(20), { period: day, collected_at: "2026-03-10T11:00:00Z" }))).body.outcome).toBe("superseded");
    expect(grp(await g(day), "standard_gift").net).toBe(10);
    expect(await q("select count(*)::int n from gift_sales_day_history where day = '2026-03-05'")).toEqual([{ n: 3 }]);
  });

  it("a refund collected later adjusts revenue on its day; the order still counts once", async () => {
    await post(batch(ROWS));
    const refund: Row = { day: "2026-03-08", order: "#900103", channel: MKT, type: "Product", product: "9202", variant: null, sku: "GIFT-HEART-L", reversed: -1, items: -1, rev: -100 };
    const r = await post(batch([...ROWS, refund], { run_id: "gsx_test_2", collected_at: "2026-03-10T10:00:00Z" }));
    expect(r.body).toMatchObject({ outcome: "accepted", days: ["2026-03-08"] });
    expect(r.body.confirmed).toHaveLength(6);
    expect((await g()).corporate).toMatchObject({ orders: 1, gift_product_net: 0 });
  });

  it("a gift-sales correction and a new classification each give the published weekly report a correction revision", async () => {
    const W = { start: "2026-02-28", end: "2026-03-06" }, now = new Date("2026-03-10T05:00:00Z");
    await post(batch(ROWS));
    const first = await checkWeeklyReports({ force: true, now });
    expect(first).toMatchObject({ outcome: "checked", created: { revision: 1 } });
    const rep = (await q("select id from reports where origin = 'automatic' and period_start = $1", [W.start]))[0];
    const rev = async (n: number) => (await q("select content, correction_note from report_revisions where report_id = $1 and revision = $2", [rep.id, n]))[0];
    expect(grp((await rev(1)).content.gift_sales, "corporate_gift").net).toBe(225);
    // Nothing changed: no revision.
    expect((await checkWeeklyReports({ now })) as any).toMatchObject({ corrections: [] });
    // A later collection reverses the pot on Mar 6 (inside the week): the published report is corrected.
    const late: Row = { day: "2026-03-06", order: "#900101", channel: "Online Store", type: "Product", product: "9101", variant: "91012", sku: "CORP-POT-20-S", reversed: -1, items: -1, rev: -225 };
    expect((await post(batch([...ROWS, late], { run_id: "gsx_corr", collected_at: "2026-03-10T10:00:00Z" }))).body.outcome).toBe("accepted");
    expect(((await checkWeeklyReports({ now })) as any).corrections).toEqual([{ week: "Feb 28 to Mar 6, 2026", revision: 2 }]);
    expect(grp((await rev(2)).content.gift_sales, "corporate_gift").net).toBe(0);
    // The Gift Catalog moves on: the review-pending air plant becomes a standard gift. Without any new sales or any
    // admin step, the next check applies it to every period as a labelled classification revision.
    await seedCatalog(2, [{ ...CATALOG[6], revenue_group: "standard_gift", needs_review: false }], "review done");
    expect(((await checkWeeklyReports({ now })) as any).corrections).toEqual([{ week: "Feb 28 to Mar 6, 2026", revision: 3 }]);
    const r3 = await rev(3);
    expect(r3.correction_note).toMatch(/Gift products: Classified with Gift Catalog version 2 \(classification revision 2/);
    expect(grp(r3.content.gift_sales, "unclassified").net).toBe(60);
    expect(await q("select kind from gift_sales_changes order by id")).toEqual([{ kind: "sales" }, { kind: "classification" }, { kind: "sales" }, { kind: "classification" }]);
  });

  it("a sales correction never reclassifies on its own; classification follows the newest revision for every day", async () => {
    await post(batch(ROWS));
    await seedCatalog(2, [{ ...CATALOG[6], revenue_group: "standard_gift", needs_review: false }], "review done");
    // Unchanged sales pick up the new classification automatically, labelled.
    const s = await g();
    expect(s.classification).toMatchObject({ revision: 2, catalog_version: 2 });
    expect(grp(s, "unclassified").net).toBe(60);
    // A later money correction on one day leaves the classification revision as it is.
    const corr: Row = { ...ROWS[11], gross: 90 };
    await post(batch(ROWS.map((r) => (r === ROWS[11] ? corr : r)), { collected_at: "2026-03-10T10:00:00Z" }));
    expect((await g()).classification).toMatchObject({ revision: 2, catalog_version: 2 });
    expect(await q("select count(*)::int n from gift_sales_class_revisions")).toEqual([{ n: 2 }]);
  });

  it("SKU matching uses each variant's newest record at the version: an old SKU or a shared SKU never matches", async () => {
    // Version 2: variant 92021's SKU changes from GIFT-HEART-L to GIFT-HEART-XL; variant 93011 takes ADDON-SHARED, as does 92011.
    await seedCatalog(2, [{ ...CATALOG[4], sku: "GIFT-HEART-XL" }, { ...CATALOG[5], sku: "ADDON-SHARED" }, { ...CATALOG[3], sku: "ADDON-SHARED" }], "sku changes");
    const v1 = await catalogAt(1, [], ["GIFT-HEART-L"]);
    expect(v1.bySku.get("GIFT-HEART-L")?.variant_id).toBe("92021");
    const v2 = await catalogAt(2, [], ["GIFT-HEART-L", "GIFT-HEART-XL", "ADDON-SHARED"]);
    expect(v2.bySku.has("GIFT-HEART-L")).toBe(false);
    expect(v2.bySku.get("GIFT-HEART-XL")?.variant_id).toBe("92021");
    expect(v2.bySku.has("ADDON-SHARED")).toBe(false);
    // The marketplace line carries only the old SKU: at version 2 it is Unclassified (not in catalog), not a standard gift.
    await post(batch(ROWS));
    expect((await g()).unclassified!.find((u: any) => u.reason === "not_in_catalog")?.net).toBe(100);
  });

  it("exceptions close only when a newer collection reconciles for all their days", async () => {
    await post(batch(ROWS));
    const r = await post(batch(ROWS.slice(1), { run_id: "gsx_bad", collected_at: fresh(), day_totals_csv: totalsCsv(ROWS) }));
    expect(r.status).toBe(422);
    expect((await g()).exceptions.map((e: any) => e.label).join(" ")).toMatch(/Mar 2 to 8, 2026: Online Store on 2026-03-02/);
    expect((await q("select status from source_connections where id = 'shopify.gift_sales'"))[0].status).toBe("failing");
    expect((await post({ run_id: "gsx_fail", period: P, stage: "sign_in", reason: "Shopify needs a person to sign in again." }, "/gift-sales/v1/failures")).status).toBe(200);
    expect((await g()).exceptions).toHaveLength(2);
    // Replaying the older accepted collection proves nothing about recovery.
    expect((await post(batch(ROWS))).body.outcome).toBe("unchanged");
    expect((await g()).exceptions).toHaveLength(2);
    // A collection for only part of the days doesn't close a week-long exception either.
    const part = { start: "2026-03-02", end: "2026-03-04" };
    await post(batch(ROWS, { period: part, collected_at: fresh() }));
    expect((await g()).exceptions).toHaveLength(2);
    // A newer reconciled collection of the whole week closes both, even with unchanged content.
    expect((await post(batch(ROWS, { collected_at: fresh() }))).body.outcome).toBe("unchanged");
    expect((await g(P, new Date(Date.now() + 3_600_000))).exceptions).toEqual([]);
    expect((await q("select status from source_connections where id = 'shopify.gift_sales'"))[0].status).toBe("ok");
  });

  it("refuses another timezone or currency, and a period longer than a month", async () => {
    expect((await post(batch(ROWS, { timezone: "UTC" }))).body.problems[0]).toMatch(/America\/Los_Angeles/);
    expect((await post(batch(ROWS, { currency: "EUR" }))).body.problems[0]).toMatch(/USD/);
    expect((await post(batch(ROWS, { period: { start: "2026-01-01", end: "2026-03-08" } }))).body.problems.join(" ")).toMatch(/at most 31 days/);
    expect(await q("select count(*)::int n from gift_sales_batches where status = 'accepted'")).toEqual([{ n: 0 }]);
  });

  it("missing days are shown as missing, never as zero; no data at all shows nothing", async () => {
    expect(await g()).toMatchObject({ status: "missing", groups: null, corporate: null });
    const part = { start: "2026-03-02", end: "2026-03-04" };
    await post(batch(ROWS, { period: part }));
    const s = await g();
    expect(s.status).toBe("incomplete");
    expect(s.missing_days).toEqual(["Mar 5 to 8, 2026"]);
    expect(s.notes.join(" ")).toMatch(/not counted as zero/);
    expect(renderToStaticMarkup(h(GiftSalesBlock, { g: s }))).toContain("Missing days (not counted as zero): Mar 5 to 8, 2026");
  });

  it("flags a stale source without changing a saved report every day", async () => {
    await post(batch(ROWS, { period: { start: "2026-03-02", end: "2026-03-04" }, collected_at: "2026-03-05T10:00:00Z" }));
    const a = await g(P, new Date("2026-03-09T12:00:00Z"));
    const b = await g(P, new Date("2026-03-12T12:00:00Z"));
    expect(a.exceptions[0].reason).toMatch(/No successful collection since 2026-03-05/);
    expect(b).toEqual(a);
  });

  it("a re-read with the same content leaves the section's fingerprint alone", async () => {
    await post(batch(ROWS));
    const f1 = fingerprintOf((await buildSnapshot(null, P.start, P.end)).content.gift_sales);
    expect((await post(batch(ROWS, { run_id: "gsx_reread", collected_at: "2026-03-09T18:00:00Z" }))).body.outcome).toBe("unchanged");
    expect(fingerprintOf((await buildSnapshot(null, P.start, P.end)).content.gift_sales)).toBe(f1);
  });

  it("a check-only upload runs every check and stores nothing (the release check before unattended collection)", async () => {
    expect((await post({ ...batch(ROWS), check_only: true })).body).toMatchObject({ outcome: "checked", ok: true, rows: ROWS.length });
    expect((await post({ ...batch(ROWS.slice(1)), day_totals_csv: totalsCsv(ROWS), check_only: true })).body).toMatchObject({ outcome: "checked", ok: false });
    expect(await q("select count(*)::int n from gift_sales_batches")).toEqual([{ n: 0 }]);
    expect(await q("select count(*)::int n from gift_sales_exceptions")).toEqual([{ n: 0 }]);
  });

  it("a delayed upload never overwrites data that a newer collection already confirmed", async () => {
    const day = { start: "2026-03-05", end: "2026-03-05" };
    const sale = (gross: number): Row[] => [{ day: "2026-03-05", order: "#900300", channel: "Online Store", type: "Product", product: "9201", variant: "92011", sku: "GIFT-KIT-10", ordered: 1, items: 1, gross }];
    expect((await post(batch(sale(10), { period: day, collected_at: "2026-03-09T10:00:00Z" }))).body.outcome).toBe("accepted");
    expect((await post(batch(sale(10), { period: day, collected_at: "2026-03-11T10:00:00Z" }))).body.outcome).toBe("unchanged");
    // Collected between the two, delivered late: older than the confirmation, so it changes nothing.
    const late = await post(batch(sale(20), { period: day, collected_at: "2026-03-10T10:00:00Z" }));
    expect(late.body).toMatchObject({ outcome: "superseded", kept_newer: ["2026-03-05"] });
    expect(grp(await g(day), "standard_gift").net).toBe(10);
    // A collection newer than the confirmation still applies.
    expect((await post(batch(sale(20), { period: day, collected_at: "2026-03-12T10:00:00Z" }))).body.outcome).toBe("accepted");
    expect(grp(await g(day), "standard_gift").net).toBe(20);
  });

  it("classification revisions only move forward, also under concurrent requests", async () => {
    await post(batch(ROWS));
    expect(await q("select catalog_version from gift_sales_class_revisions order by revision")).toEqual([{ catalog_version: 1 }]);
    await seedCatalog(2, [{ ...CATALOG[6], revenue_group: "standard_gift", needs_review: false }], "v2");
    await seedCatalog(3, [{ ...CATALOG[5], revenue_group: "standard_gift" }], "v3");
    // Many requests at once: one new revision, for the newest version.
    await Promise.all(Array.from({ length: 6 }, () => ensureClassificationRevision()));
    expect(await q("select catalog_version from gift_sales_class_revisions order by revision")).toEqual([{ catalog_version: 1 }, { catalog_version: 3 }]);
    // A request that read version 2 before version 3 existed can't add it afterwards: the lock re-reads both versions.
    expect(await ensureClassificationRevision()).toBeNull();
    // Even a lower version inserted later (a stale writer outside this path) is never the one reported.
    await q("insert into gift_sales_class_revisions (catalog_version) values (2)");
    expect((await g()).classification).toMatchObject({ catalog_version: 3 });
  });

  it("a published report older than eight weeks is corrected when a change covers its days", async () => {
    // A week of its own (Mar 7–13): reports can't be deleted between tests.
    const W = { start: "2026-03-07", end: "2026-03-13" };
    await post(batch(ROWS));
    expect(await checkWeeklyReports({ force: true, now: new Date("2026-03-17T05:00:00Z") })).toMatchObject({ created: { revision: 1 } });
    const rep = (await q("select id from reports where origin = 'automatic' and period_start = $1", [W.start]))[0];
    const later = new Date("2026-07-14T05:00:00Z");                      // the due week is now months later
    // A change to unrelated, later days leaves the old report alone.
    const july = { start: "2026-07-01", end: "2026-07-01" };
    await post(batch([], { period: july, collected_at: "2026-07-02T10:00:00Z" }));
    expect(((await checkWeeklyReports({ now: later })) as any).corrections.map((c: any) => c.week)).not.toContain("Mar 7 to 13, 2026");
    // A late sales correction inside the old week reaches it.
    const late: Row = { day: "2026-03-08", order: "#900101", channel: "Online Store", type: "Product", product: "9101", variant: "91012", sku: "CORP-POT-20-S", reversed: -1, items: -1, rev: -225 };
    expect((await post(batch([...ROWS, late], { collected_at: "2026-07-03T10:00:00Z" }))).body.outcome).toBe("accepted");
    expect(((await checkWeeklyReports({ now: later })) as any).corrections).toContainEqual({ week: "Mar 7 to 13, 2026", revision: 2 });
    // So does a classification revision (it covers every stored day).
    await seedCatalog(2, [{ ...CATALOG[6], revenue_group: "standard_gift", needs_review: false }], "v2");
    expect(((await checkWeeklyReports({ now: later })) as any).corrections).toContainEqual({ week: "Mar 7 to 13, 2026", revision: 3 });
    expect((await q("select max(revision)::int n from report_revisions where report_id = $1", [rep.id]))[0].n).toBe(3);
  });
});
