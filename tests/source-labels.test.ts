// Labels for figures from other apps: each part names its own source and the dates it actually covers.
// Rendered to static markup with synthetic data.
import { describe, it, expect } from "vitest";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { VendorDetail, AdCoverage, ScorecardAdTotals } from "../src/components";
import { includedAndGaps } from "../server/routes/dashboard";

const text = (el: any) => renderToStaticMarkup(el).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const fig = (value: number) => ({ state: "value", value });

describe("vendor drawer", () => {
  const v = {
    scopeLabel: "Covers the demo store only", period: { start: "2030-11-01", end: "2030-11-29" }, exact: false,
    salesSource: { id: "pull.plant_breakdown", label: "Plant Revenue Breakdown", updatedAt: null },
    vendorProfit: { covered: false, range: { start: "2030-11-21", end: "2030-11-27" }, note: "Gross Profit has published vendor figures for Nov 21 to 22, 2030 only; Nov 23 to 27, 2030 aren't published yet, so profit for Nov 21 to 27, 2030 isn't shown.",
      datesNote: "No sales report is saved for Nov 21 to 27, 2030.", profitSource: { id: "pull.gross_profit", label: "Gross Profit", updatedAt: null } },
    vendors: [{ id: "v1", name: "Demo Vendor", revenue: fig(500), grossProfit: { state: "missing", value: null }, margin: { state: "missing", value: null } }],
    products: [{ product_id: "p1", title: "Demo Pot", category: "Pots", revenue: 500, units: 5, grossProfit: fig(200), margin: fig(0.4), change: { absolute: null, sentiment: "" } }],
  };

  it("labels revenue with the sales report's source and dates, and gross profit and margin with Gross Profit's", () => {
    const t = text(h(VendorDetail, { v }));
    expect(t).toContain("Revenue $500.00 From Plant Revenue Breakdown · Nov 1 to 29, 2030");
    expect(t).toMatch(/Gross profit Missing From Gross Profit · Nov 21 to 27, 2030/);
    expect(t).toMatch(/Margin Missing From Gross Profit · Nov 21 to 27, 2030/);
    expect(t).toContain("No sales report is saved for Nov 21 to 27, 2030.");
    expect(t).toContain("Gross profit and margin: Gross Profit has published vendor figures for Nov 21 to 22, 2030 only");
    // The product table's profit columns say they come from the sales report's own product costs and dates.
    expect(t).toContain("Profit from Plant Revenue Breakdown product costs · Nov 1 to 29, 2030");
  });
});

describe("advertising coverage", () => {
  const nov = { start: "2030-11-01", end: "2030-11-30" };

  it("names the periods included and the days not reported, never the whole selected month", () => {
    const c = includedAndGaps(nov, [{ start: "2030-11-02", end: "2030-11-08" }, { start: "2030-11-09", end: "2030-11-15" }, { start: "2030-11-02", end: "2030-11-08" }]);
    expect(c).toEqual({ periods: [{ start: "2030-11-02", end: "2030-11-08" }, { start: "2030-11-09", end: "2030-11-15" }],
      gaps: [{ start: "2030-11-01", end: "2030-11-01" }, { start: "2030-11-16", end: "2030-11-30" }], complete: false });
    const t = text(h(AdCoverage, { c: { spend: c, purchases: c } }));
    expect(t).toBe("Spend, CPA and ROAS: Nov 2 to 8, 2030, Nov 9 to 15, 2030 · not reported: Nov 1, 2030, Nov 16 to 30, 2030");
    expect(t).not.toContain("Nov 1 to 30");
  });

  it("labels spend and CPA/ROAS separately when spend is a month total but purchases are weekly", () => {
    const spend = includedAndGaps(nov, [nov]);
    const weeks = includedAndGaps(nov, [{ start: "2030-11-02", end: "2030-11-08" }]);
    const t = text(h(AdCoverage, { c: { spend, purchases: weeks } }));
    expect(t).toContain("Spend: Nov 1 to 30, 2030");
    expect(t).toContain("CPA and ROAS: Nov 2 to 8, 2030 · not reported: Nov 1, 2030, Nov 9 to 30, 2030");
    // Withheld CPA/ROAS claims no coverage.
    expect(text(h(AdCoverage, { c: { spend, purchases: null } }))).toBe("Spend: Nov 1 to 30, 2030");
  });
});

describe("scorecard ad totals", () => {
  it("shows total ad spend and revenue ÷ ad spend with the scorecard as source and the periods included", () => {
    const t = { spend: fig(250), revenue: fig(1000), roas: fig(4), source: { id: "sheet.eos_scorecard", label: "EOS scorecard (month totals)", updatedAt: null },
      coverage: { periods: [{ start: "2030-11-02", end: "2030-11-08" }], gaps: [{ start: "2030-11-09", end: "2030-11-15" }], complete: false } };
    const out = text(h(ScorecardAdTotals, { t }));
    expect(out).toContain("Total ad spend $250.00");
    expect(out).toContain("ROAS (revenue ÷ ad spend) 4.00x");
    expect(out).toContain("not ad-attributed");
    expect(out).toContain("From EOS scorecard (month totals)");
    expect(out).toContain("Spend: Nov 2 to 8, 2030 · not reported: Nov 9 to 15, 2030");
    const none = text(h(ScorecardAdTotals, { t: { ...t, revenue: { state: "missing", value: null }, roas: { state: "missing", value: null, note: "x" } } }));
    expect(none).toMatch(/ROAS \(revenue ÷ ad spend\) Missing/);
  });
});
