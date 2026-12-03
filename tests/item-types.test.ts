// Item types on the Sales page: share of revenue by category, the products in each, and the CSV report. Synthetic data.
import { describe, it, expect } from "vitest";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { itemTypeGroups, salesCsv, ItemTypes } from "../src/components";

const ch = (absolute: number | null) => ({ absolute, sentiment: "" });
const products = [
  { product_id: "a", title: "Photo Coloring Book", category: "Coloring books", url: "https://example.com/a", revenue: 600, units: 20, orders: 18, change: ch(100), isNew: false },
  { product_id: "b", title: "Pet Coloring Book, \"Deluxe\"", category: "Coloring books", revenue: 200, units: 5, orders: 5, change: ch(-50), isNew: false },
  { product_id: "c", title: "Name Blanket", category: "Blankets", revenue: 150, units: 3, orders: 3, change: ch(150), isNew: true },
  { product_id: "d", title: "Velvet Stocking", category: "Stockings", revenue: 50, units: 2, orders: 2, change: ch(10), isNew: false },
  { product_id: "e", title: "Old Ornament", category: "Ornaments", revenue: 0, units: 0, orders: 0, change: ch(-40), isNew: false, dropped: true },
  { product_id: "f", title: "Rush fee", category: null, revenue: 0, units: 0, orders: 0, change: ch(null), isNew: false },
];

describe("item type groups", () => {
  it("adds up revenue, shares and the comparison period per type", () => {
    const { total, groups } = itemTypeGroups(products);
    expect(total).toMatchObject({ value: 1000, state: "value" });
    expect(groups.map((g) => [g.name, g.revenue.value, g.share])).toEqual([["Coloring books", 800, 0.8], ["Blankets", 150, 0.15], ["Stockings", 50, 0.05], ["Ornaments", 0, 0], ["Uncategorized", 0, 0]]);
    expect(groups[0].prior).toBe(750);            // 500 + 250
    expect(groups[1].prior).toBe(0);              // a new product had no sales before
    expect(groups[3].prior).toBe(40);             // a product with no sales now keeps its earlier sales
    expect(groups[4].prior).toBeNull();           // no comparison figure
    expect(groups[0].products.map((p: any) => p.product_id)).toEqual(["a", "b"]);
  });

  it("shows a pie, the share of each type and, when opened, the products in it", () => {
    const html = renderToStaticMarkup(h(ItemTypes, { products, hasComparison: true }));
    expect(html).toContain("<svg");
    expect(html).toContain('aria-label="Share of revenue by item type"');
    const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(text).toContain("Coloring books 80.0% $800.00 25 2 +$50.00 (+7%)");
    expect(text).toContain("Blankets 15.0% $150.00 3 1 New");
    expect(text).toContain("Total $1,000.00");
  });
});

describe("CSV report", () => {
  const d = { period: { start: "2030-11-21", end: "2030-11-27" }, comparison: { start: "2030-11-14", end: "2030-11-20" }, products };
  const rows = salesCsv(d, "p2s", "2030-12-03T07:00:00.000Z").trim().split("\r\n");
  it("has dates, item type rows then product rows ranked by revenue, shares, trend and best sellers", () => {
    expect(rows[0]).toBe("report_generated_at,business,period_start,period_end,comparison_start,comparison_end,row_type,item_type,rank,product,listing_url,revenue,share_of_total_pct,share_of_item_type_pct,units,orders,previous_revenue,change,change_pct,trend,best_seller,data_note");
    expect(rows[1]).toBe("2030-12-03T07:00:00.000Z,p2s,2030-11-21,2030-11-27,2030-11-14,2030-11-20,item_type,Coloring books,1,,,800.00,80.00,100.00,25,23,750.00,50.00,6.67,Growing,,");
    expect(rows[6]).toBe("2030-12-03T07:00:00.000Z,p2s,2030-11-21,2030-11-27,2030-11-14,2030-11-20,product,Coloring books,1,Photo Coloring Book,https://example.com/a,600.00,60.00,75.00,20,18,500.00,100.00,20.00,Growing,Top 10,");
    // Quotes and commas in titles are escaped.
    expect(rows[7]).toContain(',"Pet Coloring Book, ""Deluxe""",');
    expect(rows[7]).toContain(",Declining,Top 10");
    expect(rows.find((r) => r.includes("Name Blanket"))).toContain(",0.00,150.00,,New,Top 10");
    // A product with no sales this period has no rank and is never a best seller.
    expect(rows.find((r) => r.includes("Old Ornament"))).toContain(",product,Ornaments,,Old Ornament,");
    expect(rows.find((r) => r.includes("Old Ornament"))).toMatch(/,No sales this period,,$/);
    expect(rows.find((r) => r.includes("Rush fee"))).toContain(",Uncategorized,");
    expect(rows.find((r) => r.includes("Rush fee"))).toMatch(/,No comparison,,$/);    // no sales: not a best seller
    expect(rows).toHaveLength(1 + 5 + 6);
  });
});

describe("review fixes", () => {
  const base = { change: ch(null), isNew: false };
  it("keeps missing figures missing and marks partial totals incomplete", () => {
    const ps = [
      { ...base, product_id: "m1", title: "Book A", category: "Coloring books", revenue: 100, units: 4, orders: 3 },
      { ...base, product_id: "m2", title: "Book B", category: "Coloring books", revenue: null, units: null, orders: null },
      { ...base, product_id: "m3", title: "Mystery", category: "Other", revenue: null, units: null, orders: null },
    ];
    const { total, groups } = itemTypeGroups(ps);
    expect(total).toMatchObject({ value: 100, missing: 2, state: "incomplete" });
    expect(groups[0]).toMatchObject({ name: "Coloring books", revenue: { value: 100, missing: 1, state: "incomplete" }, units: { value: 4, state: "incomplete" } });
    expect(groups[1]).toMatchObject({ name: "Other", revenue: { value: null, state: "missing" }, units: { value: null, state: "missing" }, share: null });
    const text = renderToStaticMarkup(h(ItemTypes, { products: ps, hasComparison: false })).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(text).toContain("Coloring books 100.0% $100.00 (incomplete) 4 (incomplete)");
    expect(text).toContain("Other — Missing Missing");
    expect(text).toContain("Total $100.00 (incomplete)");
    expect(text).toContain("Shares use known revenue only.");
    const rows = salesCsv({ period: { start: "2030-11-21", end: "2030-11-27" }, products: ps }, "p2s", "t").trim().split("\r\n");
    const bookB = rows.find((r) => r.includes(",Book B,"))!;
    expect(bookB).toContain(",product,Coloring books,,Book B,,,,,,,");          // no rank, blank revenue/shares/units/orders, never 0.00
    expect(bookB).toMatch(/,revenue missing; units missing; orders missing$/);
    expect(rows.find((r) => r.includes(",item_type,Coloring books,"))).toMatch(/,100\.00,100\.00,100\.00,4,3,.*,revenue incomplete \(1 missing\); units incomplete \(1 missing\); orders incomplete \(1 missing\)$/);
    expect(rows.find((r) => r.includes(",item_type,Other,"))).toContain(",item_type,Other,2,,,,,,,,");
  });

  it("refunds: keeps signed values and shows signed bars instead of a pie", () => {
    const ps = [
      { ...base, product_id: "r1", title: "Book", category: "Coloring books", revenue: 100, units: 2, orders: 2 },
      { ...base, product_id: "r2", title: "Refunded blanket", category: "Blankets", revenue: -20, units: 0, orders: 1 },
    ];
    const { groups, hasNegative } = itemTypeGroups(ps);
    expect(hasNegative).toBe(true);
    expect(groups.map((g) => [g.name, g.revenue.value, g.share])).toEqual([["Coloring books", 100, 1.25], ["Blankets", -20, -0.25]]);
    const html = renderToStaticMarkup(h(ItemTypes, { products: ps, hasComparison: false }));
    expect(html).not.toContain('aria-label="Share of revenue by item type"');   // no pie
    expect(html).toContain("Net revenue by item type, including refunds");
    expect((html.match(/<rect /g) ?? []).length).toBe(2);                     // the negative type is drawn too
    const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(text).toContain("Shown as bars: a pie can&#x27;t show negative values.");
    expect(text).toContain("Share of net revenue");
    expect(text).toContain("Blankets -25.0% -$20.00");
    const rows = salesCsv({ period: { start: "2030-11-21", end: "2030-11-27" }, products: ps }, "p2s", "t").trim().split("\r\n");
    expect(rows.find((r) => r.includes(",item_type,Blankets,"))).toContain(",-20.00,-25.00,100.00,0,1,");
    expect(rows.find((r) => r.includes(",Refunded blanket,"))).toContain(",-20.00,-25.00,100.00,0,1,");
  });

  it("protects text against spreadsheet formulas and leaves numbers alone", () => {
    const ps = [
      { ...base, product_id: "f1", title: "=1+1", category: "+Cmd", url: "@x", revenue: -5, units: 1, orders: 1 },
      { ...base, product_id: "f2", title: "-SUM(A1)", category: "Coloring books", revenue: 10, units: 1, orders: 1 },
    ];
    const rows = salesCsv({ period: { start: "2030-11-21", end: "2030-11-27" }, products: ps }, "p2s", "t").trim().split("\r\n");
    const f1 = rows.find((r) => r.includes("'=1+1"))!;
    expect(f1).toContain(",product,'+Cmd,2,'=1+1,'@x,-5.00,");               // text prefixed, negative revenue stays a number
    expect(rows.find((r) => r.includes("SUM"))).toContain(",'-SUM(A1),");
    expect(rows.some((r) => /,=1\+1,/.test(r))).toBe(false);
  });
});
