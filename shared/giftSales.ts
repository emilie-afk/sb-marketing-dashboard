// Gift-product sales and rule-identified corporate orders, from Shopify order lines (pure: parsing, checks,
// reconciliation, classification and the report section). No I/O here; server/giftSales/* stores and loads.
//
// Source: two exports of Shopify's `sales` dataset for the same dates, collected together by the Plant Revenue
// Breakdown collector:
//   lines       GROUP BY day, order_name, sales_channel, line_type, product_id, product_variant_id, product_variant_sku
//   day totals  GROUP BY sales_channel TIMESERIES day (the independent total every line file must add up to; it lists
//               every day, a day without sales as one zero row, which is the evidence that the day was collected)
// Conventions (same as the main revenue report): transaction (event) dates in America/Los_Angeles, USD. A refund,
// return or order edit lands on the day it happens. Sellbrite and Faire are left out, as in the Website revenue row.
//
// Classification reuses the Gift Catalog's own versions (the newest automatic classification revision, the same for every
// period): a line matches its variant by variant id, or by SKU only when that version marks the SKU unique; never by title. Whatever cannot be matched, or whose revenue group is not applied
// (waiting for review or not classified), is Unclassified, with its revenue shown. Product choice never proves the
// buyer is a company: corporate orders come only from verified corporate marketplace channels (private settings).
import type { DateRange } from "./dates";
import { addDays, eachDay, formatRange, isIsoDate } from "./dates";
import { REVENUE_GROUPS, type RevenueGroup } from "./giftVocabulary";

export const GIFT_SALES_SOURCE_ID = "shopify.gift_sales";
export const GIFT_SALES_TZ = "America/Los_Angeles";
export const GIFT_SALES_CURRENCY = "USD";
/** The query's LIMIT. A file that reaches it may have been cut short, so it is refused. */
export const GIFT_SALES_ROW_LIMIT = 5000;
export const GIFT_SALES_MAX_DAYS = 31;
/** Channels left out, as in the main report's Website revenue (Amazon via Sellbrite and Faire are reported on their own). */
export const DEFAULT_EXCLUDED_CHANNELS = ["Sellbrite", "Faire: Sell Wholesale"];

export const MEASURES = ["qty_ordered", "qty_reversed", "net_items", "gross", "discounts", "reversals", "net", "shipping", "taxes", "total"] as const;
export type Measure = (typeof MEASURES)[number];
const INT_MEASURES = new Set<Measure>(["qty_ordered", "qty_reversed", "net_items"]);
export type Measures = Record<Measure, number>;

const DIMENSIONS: Record<string, string> = {
  "Day": "day", "Order name": "order_name", "Sales channel": "sales_channel", "Line type": "line_type",
  "Product ID": "product_id", "Product variant ID": "variant_id", "Product variant SKU": "sku",
};
const MEASURE_HEADERS: Record<string, Measure> = {
  "Quantity ordered": "qty_ordered", "Reversed quantity": "qty_reversed", "Net items sold": "net_items",
  "Gross sales": "gross", "Discounts": "discounts", "Sales reversals": "reversals", "Net sales": "net",
  "Shipping charges": "shipping", "Taxes": "taxes", "Total sales": "total",
};
const LINE_DIMS = ["day", "order_name", "sales_channel", "line_type", "product_id", "variant_id", "sku"];
const TOTAL_DIMS = ["day", "sales_channel"];
/** A column that could identify a customer is never accepted, whatever the rest of the file says. */
const CUSTOMER_RE = /(customer|buyer|e-?mail|phone|address|city|province|postal|zip|billing|recipient|company|first name|last name)/i;

export type LineType = "product" | "shipping" | "adjustment" | "other";
export type OrderLine = Measures & {
  day: string; order_name: string; sales_channel: string; line_type: LineType; line_type_raw: string;
  product_id: string | null; variant_id: string | null; sku: string | null;
};
export type DayTotal = Measures & { day: string; sales_channel: string };

// ------------------------------------------------------------------ CSV
export function parseCsv(text: string): string[][] {
  const s = String(text).replace(/^\uFEFF/, "");
  const rows: string[][] = []; let row: string[] = [], field = "", q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (q) rows.push(["\u0000unterminated"]);
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((x) => x !== ""));
}

const MONTHS: Record<string, string> = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
/** "2026-12-14", "2026-12-14T00:00:00-08:00" or "Dec 14, 2026" → "2026-12-14"; anything else → null. */
export function parseDay(raw: string): string | null {
  const s = raw.trim();
  const iso = /^(\d{4}-\d{2}-\d{2})(T[0-9:.]+([+-]\d{2}:?\d{2}|Z)?)?$/.exec(s);
  if (iso) return isIsoDate(iso[1]) ? iso[1] : null;
  const m = /^([A-Za-z]{3})[a-z]*\.? (\d{1,2}), (\d{4})$/.exec(s);
  if (m && MONTHS[m[1].toLowerCase()]) { const d = `${m[3]}-${MONTHS[m[1].toLowerCase()]}-${m[2].padStart(2, "0")}`; return isIsoDate(d) ? d : null; }
  return null;
}
const blankDim = (s: string | undefined) => s === undefined || ["", "none", "null", "(none)", "—", "-"].includes(s.trim().toLowerCase());
/** Plain numbers only (Shopify's export): "1234.5", "-13.00", optionally "$1,234.50". Empty or text is malformed. */
export function parseNumber(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  let s = raw.trim().replace(/[\u2212\u2011]/g, "-");
  const neg = /^\(.*\)$/.test(s); if (neg) s = s.slice(1, -1);
  s = s.replace(/^(-?)\$/, "$1").replace(/,(?=\d{3}(\D|$))/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? (neg ? -n : n) : null;
}
const lineTypeOf = (raw: string): LineType => {
  const s = raw.trim().toLowerCase();
  return s === "product" ? "product" : s === "shipping" ? "shipping" : s === "sale adjustment" || s === "adjustment" ? "adjustment" : "other";
};
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const zero = (): Measures => Object.fromEntries(MEASURES.map((m) => [m, 0])) as Measures;
const addInto = (a: Measures, b: Measures) => { for (const m of MEASURES) a[m] += b[m]; return a; };

type Parsed<T> = { ok: true; rows: T[]; fileTotals: { scope: "grand" | "day"; day: string | null; m: Measures }[]; warnings: string[] } | { ok: false; problems: string[] };

function parseTable<T>(text: string, dims: string[], period: DateRange, build: (dim: Record<string, string>, m: Measures) => T, label: string): Parsed<T> {
  const rows = parseCsv(text);
  if (rows.some((r) => r[0] === "\u0000unterminated")) return { ok: false, problems: [`The ${label} file ends inside a quoted value (incomplete download).`] };
  if (!rows.length) return { ok: false, problems: [`The ${label} file is empty (no header).`] };
  const header = rows[0].map((h) => h.trim());
  const leaked = header.filter((h) => CUSTOMER_RE.test(h));
  if (leaked.length) return { ok: false, problems: [`The ${label} file has customer-looking columns (${leaked.join(", ")}); refused.`] };
  const col = new Map<string, number>();
  header.forEach((h, i) => {
    const k = DIMENSIONS[h] ?? MEASURE_HEADERS[h];
    if (k && !col.has(k)) col.set(k, i);
  });
  const missing = [...dims, ...MEASURES].filter((k) => !col.has(k));
  if (missing.length) return { ok: false, problems: [`The ${label} file is missing columns: ${missing.join(", ")}. The saved query must match the collector's.`] };
  const extraDims = header.filter((h) => DIMENSIONS[h] && !dims.includes(DIMENSIONS[h]));
  if (extraDims.length) return { ok: false, problems: [`The ${label} file is grouped by more than expected (${extraDims.join(", ")}).`] };

  const problems: string[] = [], warnings: string[] = [];
  const out: T[] = [];
  const fileTotals: { scope: "grand" | "day"; day: string | null; m: Measures }[] = [];
  rows.slice(1).forEach((r, i) => {
    const n = i + 2;
    if (r.length !== header.length) { problems.push(`Row ${n} has ${r.length} cells, not ${header.length} (malformed or cut off).`); return; }
    const m = zero();
    for (const k of MEASURES) {
      const v = parseNumber(r[col.get(k)!]);
      if (v === null) { problems.push(`Row ${n}: "${r[col.get(k)!]}" is not a number (${k}).`); return; }
      if (INT_MEASURES.has(k) && !Number.isInteger(v)) { problems.push(`Row ${n}: ${k} must be a whole number.`); return; }
      m[k] = v;
    }
    const raw: Record<string, string> = {};
    for (const d of dims) raw[d] = r[col.get(d)!] ?? "";
    // Shopify's own total lines: everything but the day blank (a day subtotal) or all blank / "Total" (the file total).
    const others = dims.filter((d) => d !== "day");
    if (others.every((d) => blankDim(raw[d]))) {
      const dayTxt = raw.day.trim();
      const d = parseDay(dayTxt);
      if (d) { fileTotals.push({ scope: "day", day: d, m }); return; }
      // The file total: blank, "Total"/"Summary", or the period as a range ("Nov 1 – 7, 2026").
      if (blankDim(dayTxt) || /^(total|summary)$/i.test(dayTxt) || /\d\s*(–|-|to)\s*\d/.test(dayTxt)) { fileTotals.push({ scope: "grand", day: null, m }); return; }
    }
    const day = parseDay(raw.day);
    if (!day) { problems.push(`Row ${n}: "${raw.day}" is not a date.`); return; }
    if (day < period.start || day > period.end) { problems.push(`Row ${n}: ${day} is outside ${period.start} – ${period.end}.`); return; }
    raw.day = day;
    // Shopify's identity on every row: net = gross + discounts + reversals (discounts and reversals are negative).
    if (Math.abs(m.gross + m.discounts + m.reversals - m.net) > 0.011) { problems.push(`Row ${n}: net sales ${m.net} ≠ gross ${m.gross} + discounts ${m.discounts} + reversals ${m.reversals}.`); return; }
    if (Math.abs(m.net + m.shipping + m.taxes - m.total) > 0.011) warnings.push(`Row ${n}: total sales includes ${r2(m.total - m.net - m.shipping - m.taxes)} beyond net, shipping and taxes (duties or fees).`);
    out.push(build(raw, m));
  });
  if (problems.length) return { ok: false, problems: problems.slice(0, 20).concat(problems.length > 20 ? [`… and ${problems.length - 20} more.`] : []) };
  return { ok: true, rows: out, fileTotals, warnings: warnings.slice(0, 20) };
}

export function parseOrderLines(text: string, period: DateRange): Parsed<OrderLine> {
  const res = parseTable<OrderLine>(text, LINE_DIMS, period, (d, m) => ({
    ...m, day: d.day, order_name: d.order_name.trim(), sales_channel: d.sales_channel.trim(),
    line_type: lineTypeOf(d.line_type), line_type_raw: d.line_type.trim(),
    product_id: blankDim(d.product_id) ? null : d.product_id.trim(),
    variant_id: blankDim(d.variant_id) ? null : d.variant_id.trim(),
    sku: blankDim(d.sku) ? null : d.sku.trim(),
  }), "order lines");
  if (!res.ok) return res;
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const l of res.rows) {
    if (!/^#?[A-Za-z0-9-]{1,40}$/.test(l.order_name)) problems.push(`Order "${l.order_name}" is not an order name.`);
    if (!l.sales_channel) problems.push(`Order ${l.order_name} on ${l.day} has no sales channel.`);
    if (l.product_id && !/^\d{1,20}$/.test(l.product_id)) problems.push(`Order ${l.order_name}: product id "${l.product_id}" is not a store id.`);
    if (l.variant_id && !/^\d{1,20}$/.test(l.variant_id)) problems.push(`Order ${l.order_name}: variant id "${l.variant_id}" is not a store id.`);
    const k = lineKey(l);
    if (seen.has(k)) problems.push(`Order ${l.order_name} has the same line twice on ${l.day} (the export repeats a group).`);
    seen.add(k);
  }
  if (problems.length) return { ok: false, problems: [...new Set(problems)].slice(0, 20) };
  return res;
}
/**
 * Day totals come from a TIMESERIES query, so every day of the period is listed: by channel when it had sales, or as
 * one all-zero row without a channel when it had none. Those rows are the evidence that a day was collected; the list
 * of days present is returned so a day that is absent is never read as zero.
 */
export function parseDayTotals(text: string, period: DateRange): Parsed<DayTotal> & { daysPresent?: string[] } {
  const res = parseTable<DayTotal>(text, TOTAL_DIMS, period, (d, m) => ({ ...m, day: d.day, sales_channel: d.sales_channel.trim() }), "day totals");
  if (!res.ok) return res;
  const seen = new Set<string>();
  for (const t of res.rows) {
    const k = `${t.day}|${t.sales_channel}`;
    if (seen.has(k)) return { ok: false, problems: [`Day totals list ${t.sales_channel} on ${t.day} twice.`] };
    seen.add(k);
  }
  const days = new Set<string>([...res.rows.map((t) => t.day), ...res.fileTotals.filter((f) => f.scope === "day").map((f) => f.day!)]);
  for (const f of res.fileTotals) if (f.scope === "day" && !res.rows.some((t) => t.day === f.day) && MEASURES.some((m) => Math.abs(f.m[m]) > 0.0049))
    return { ok: false, problems: [`Day totals show sales on ${f.day} without a sales channel.`] };
  return { ...res, daysPresent: [...days].sort() };
}
/** Stable identity of a line within a day: Shopify groups by these, so two lines of one variant are already summed. */
export const lineKey = (l: Pick<OrderLine, "day" | "order_name" | "sales_channel" | "line_type_raw" | "product_id" | "variant_id" | "sku">) =>
  [l.day, l.order_name, l.sales_channel, l.line_type_raw.toLowerCase(), l.product_id ?? "", l.variant_id ?? "", l.sku ?? ""].join("|");

// ------------------------------------------------------------------ reconciliation
export type Reconciliation = {
  ok: boolean;
  problems: string[];
  warnings: string[];
  days: string[];                       // days with at least one line or total
  checked: number;                      // day × channel groups compared
  totals: { lines: Measures; source: Measures };
};
const tolerance = (rows: number) => 0.005 + 0.005 * Math.max(1, rows);

/**
 * Every day × channel of the line file must equal the independent day totals, measure by measure (units exactly,
 * money within rounding), and both files' own total lines must agree with their rows. Anything else means rows were
 * dropped, duplicated or changed on the way, so nothing is stored.
 */
export function reconcile(lines: Extract<Parsed<OrderLine>, { ok: true }>, totals: Extract<Parsed<DayTotal>, { ok: true }>, opts: { rowLimit?: number } = {}): Reconciliation {
  const problems: string[] = [], warnings = [...lines.warnings, ...totals.warnings];
  const limit = opts.rowLimit ?? GIFT_SALES_ROW_LIMIT;
  if (lines.rows.length + lines.fileTotals.length >= limit) problems.push(`The order-line file has ${lines.rows.length} rows, at the query limit of ${limit}: it may be cut short. Collect fewer days at a time.`);
  if (totals.rows.length + totals.fileTotals.length >= limit) problems.push(`The day totals file reaches the query limit of ${limit}.`);
  const byKey = new Map<string, { m: Measures; n: number }>();
  for (const l of lines.rows) {
    const k = `${l.day}|${l.sales_channel}`;
    const g = byKey.get(k) ?? byKey.set(k, { m: zero(), n: 0 }).get(k)!;
    addInto(g.m, l); g.n++;
  }
  const src = new Map(totals.rows.map((t) => [`${t.day}|${t.sales_channel}`, t]));
  const keys = [...new Set([...byKey.keys(), ...src.keys()])].sort();
  for (const k of keys) {
    const [day, channel] = k.split("|");
    const a = byKey.get(k), b = src.get(k);
    if (!b) { problems.push(`${channel} on ${day}: order lines exist but the day totals have none.`); continue; }
    if (!a) {
      // A day total that is all zero (Shopify lists a channel with nothing net) needs no lines.
      if (MEASURES.some((m) => Math.abs(b[m]) > 0.0049)) problems.push(`${channel} on ${day}: the day totals show sales but no order lines came through (missing rows or pages).`);
      continue;
    }
    for (const m of MEASURES) {
      const diff = a.m[m] - b[m];
      const bad = INT_MEASURES.has(m) ? Math.round(diff) !== 0 : Math.abs(diff) > tolerance(a.n);
      if (bad) problems.push(`${channel} on ${day}: ${m} adds up to ${r2(a.m[m])} in the order lines but ${r2(b[m])} in the day totals.`);
    }
  }
  // Each file's own total lines must agree with its rows.
  const fileCheck = (label: string, rows: (Measures & { day: string })[], fts: { scope: "grand" | "day"; day: string | null; m: Measures }[]) => {
    for (const ft of fts) {
      const subset = ft.scope === "grand" ? rows : rows.filter((r) => r.day === ft.day);
      const s = subset.reduce((acc, r) => addInto(acc, r), zero());
      for (const m of MEASURES) {
        const diff = s[m] - ft.m[m];
        const bad = INT_MEASURES.has(m) ? Math.round(diff) !== 0 : Math.abs(diff) > tolerance(subset.length);
        if (bad) problems.push(`The ${label} file's own ${ft.scope === "grand" ? "total" : `${ft.day} subtotal`} line says ${m} ${r2(ft.m[m])}, its rows add up to ${r2(s[m])}.`);
      }
    }
  };
  fileCheck("order-line", lines.rows, lines.fileTotals);
  fileCheck("day totals", totals.rows, totals.fileTotals);
  const sum = (rows: Measures[]) => { const s = rows.reduce((acc, r) => addInto(acc, r), zero()); for (const m of MEASURES) s[m] = INT_MEASURES.has(m) ? Math.round(s[m]) : r2(s[m]); return s; };
  return {
    ok: problems.length === 0, problems: problems.slice(0, 30), warnings: warnings.slice(0, 20),
    days: [...new Set(keys.map((k) => k.split("|")[0]))].sort(), checked: keys.length,
    totals: { lines: sum(lines.rows), source: sum(totals.rows) },
  };
}

/** Parses and reconciles one batch. `ok: false` means nothing may be stored. */
export function checkBatch(input: { linesCsv: string; dayTotalsCsv: string; period: DateRange; rowLimit?: number }) {
  const l = parseOrderLines(input.linesCsv, input.period);
  if (!l.ok) return { ok: false as const, problems: l.problems };
  const t = parseDayTotals(input.dayTotalsCsv, input.period);
  if (!t.ok) return { ok: false as const, problems: t.problems };
  // Every day needs evidence (sales by channel, or Shopify's zero row for a day without sales). A short or header-only
  // file never stands for days it doesn't list.
  const present = new Set(t.daysPresent ?? []);
  const absent = eachDay(input.period).filter((d) => !present.has(d));
  if (absent.length) return { ok: false as const, problems: [`The day totals have no row for ${absent.length === 1 ? absent[0] : `${absent.length} days (${absent[0]} … ${absent[absent.length - 1]})`}, so those days were not shown to be collected. Collect the day totals as a daily series (TIMESERIES day).`] };
  const rec = reconcile(l, t, { rowLimit: input.rowLimit });
  if (!rec.ok) return { ok: false as const, problems: rec.problems, reconciliation: rec };
  return { ok: true as const, lines: l.rows, dayTotals: t.rows, reconciliation: rec };
}

// ------------------------------------------------------------------ settings (private, stored in the database)
export type CorporateChannel = { channel: string; label: string; verified_on: string | null; verification_note?: string };
export type GiftSalesSettings = {
  excluded_channels: string[];          // left out entirely, as in the main report
  service_product_ids: string[];        // product lines that are services (e.g. shipping protection): never gift products
  corporate_channels: CorporateChannel[];
  stale_after_days: number;             // an update older than this is reported as an exception
};
export const DEFAULT_SETTINGS: GiftSalesSettings = { excluded_channels: DEFAULT_EXCLUDED_CHANNELS, service_product_ids: [], corporate_channels: [], stale_after_days: 2 };

export function checkSettings(v: unknown): { ok: true; value: GiftSalesSettings } | { ok: false; problems: string[] } {
  const p: string[] = [];
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const strList = (k: string, re: RegExp, max: number) => {
    const x = o[k] ?? (DEFAULT_SETTINGS as any)[k];
    if (!Array.isArray(x) || x.length > max || x.some((s) => typeof s !== "string" || !re.test(s))) { p.push(`${k} must be a list of up to ${max} values.`); return []; }
    return [...new Set(x as string[])];
  };
  const excluded_channels = strList("excluded_channels", /^.{1,80}$/, 50);
  const service_product_ids = strList("service_product_ids", /^\d{1,20}$/, 200);
  const cc = o.corporate_channels ?? [];
  const corporate_channels: CorporateChannel[] = [];
  if (!Array.isArray(cc) || cc.length > 30) p.push("corporate_channels must be a list of up to 30 channels.");
  else for (const c of cc as any[]) {
    if (!c || typeof c.channel !== "string" || !c.channel.trim() || c.channel.length > 80 || typeof c.label !== "string" || !c.label.trim() || c.label.length > 60) { p.push("Each corporate channel needs channel and label."); continue; }
    if (c.verified_on !== null && c.verified_on !== undefined && !isIsoDate(c.verified_on)) { p.push(`verified_on for ${c.channel} must be YYYY-MM-DD or null.`); continue; }
    if (excluded_channels.includes(c.channel.trim())) { p.push(`${c.channel} is excluded; it cannot also be a corporate channel.`); continue; }
    corporate_channels.push({ channel: c.channel.trim(), label: c.label.trim(), verified_on: c.verified_on ?? null,
      ...(typeof c.verification_note === "string" && c.verification_note.trim() ? { verification_note: c.verification_note.trim().slice(0, 300) } : {}) });
  }
  if (new Set(corporate_channels.map((c) => c.channel)).size !== corporate_channels.length) p.push("A corporate channel is listed twice.");
  const sad = o.stale_after_days ?? DEFAULT_SETTINGS.stale_after_days;
  if (!Number.isInteger(sad) || (sad as number) < 1 || (sad as number) > 14) p.push("stale_after_days must be 1 to 14.");
  return p.length ? { ok: false, problems: p } : { ok: true, value: { excluded_channels, service_product_ids, corporate_channels, stale_after_days: sad as number } };
}

// ------------------------------------------------------------------ classification
export type CatalogVariant = { variant_id: string; product_id: string; revenue_group: RevenueGroup; needs_review: boolean;
  sku: string | null; sku_unique: boolean; title: string | null };
/** The catalog as it stood at one version. */
export type CatalogAt = { version: number; byVariant: Map<string, CatalogVariant>; bySku: Map<string, CatalogVariant> };
export type UnclassifiedReason = "no_variant" | "not_in_catalog" | "awaiting_review" | "not_classified";
export type LineClass =
  | { kind: "excluded_channel" }
  | { kind: "not_product" }
  | { kind: "service" }
  | { kind: "classified"; group: Exclude<RevenueGroup, "unclassified">; match: "variant" | "sku"; variant: CatalogVariant }
  | { kind: "unclassified"; reason: UnclassifiedReason; variant?: CatalogVariant };

export function classifyLine(l: OrderLine, cat: CatalogAt, s: GiftSalesSettings): LineClass {
  if (s.excluded_channels.includes(l.sales_channel)) return { kind: "excluded_channel" };
  if (l.line_type !== "product") return { kind: "not_product" };
  if (l.product_id && s.service_product_ids.includes(l.product_id)) return { kind: "service" };
  let v: CatalogVariant | undefined, match: "variant" | "sku" = "variant";
  if (l.variant_id) v = cat.byVariant.get(l.variant_id);
  if (!v && l.sku) { const bySku = cat.bySku.get(l.sku); if (bySku?.sku_unique) { v = bySku; match = "sku"; } }
  if (!v) return { kind: "unclassified", reason: l.variant_id || l.sku ? "not_in_catalog" : "no_variant" };
  if (v.revenue_group === "unclassified") return { kind: "unclassified", reason: v.needs_review ? "awaiting_review" : "not_classified", variant: v };
  return { kind: "classified", group: v.revenue_group, match, variant: v };
}

// ------------------------------------------------------------------ the report section
export type StoredLine = OrderLine;
/** The automatic classification revision every period is shown with: the Gift Catalog version it applies, and when. */
export type ClassificationRevision = { revision: number; catalog_version: number; applied_on: string };
export type GiftSalesInput = {
  range: DateRange;
  lines: StoredLine[];                                  // current lines for days in range (one batch per day)
  coveredDays: string[];                                // days in range with accepted, reconciled data
  firstSaleDay: Map<string, string>;                    // order → its first product sale day (all stored data)
  catalog: CatalogAt;                                   // the catalog at the classification revision's version
  classification: ClassificationRevision | null;
  settings: GiftSalesSettings;
  lastUpdate: string | null;                            // newest collection behind the covered days
  newestCollection?: string | null;                     // newest accepted collection overall (staleness)
  exceptions: { source: string; period: DateRange; reason: string; at: string }[];
  now?: Date;
};
const GIFT_GROUPS = ["corporate_gift", "event_gift", "standard_gift"] as const;
const REASON_LABELS: Record<UnclassifiedReason, string> = {
  no_variant: "No product variant on the line (custom or deleted item)",
  not_in_catalog: "Variant not in the Gift Catalog",
  awaiting_review: "Revenue group waiting for review",
  not_classified: "Not classified yet",
};
type Agg = { net: number; units_ordered: number; units_reversed: number; net_units: number };
const agg = (): Agg => ({ net: 0, units_ordered: 0, units_reversed: 0, net_units: 0 });
const addAgg = (a: Agg, l: OrderLine) => { a.net += l.net; a.units_ordered += l.qty_ordered; a.units_reversed += Math.abs(l.qty_reversed); a.net_units += l.net_items; };
const fin = (a: Agg) => ({ net: r2(a.net), units_ordered: a.units_ordered, units_reversed: a.units_reversed, net_units: a.net_units });

function ranges(days: string[]) {
  const out: DateRange[] = [];
  for (const d of days) { const last = out[out.length - 1]; if (last && addDays(last.end, 1) === d) last.end = d; else out.push({ start: d, end: d }); }
  return out;
}

export function giftSalesSection(x: GiftSalesInput) {
  const days = eachDay(x.range);
  const covered = new Set(x.coveredDays.filter((d) => d >= x.range.start && d <= x.range.end));
  const missingDays = days.filter((d) => !covered.has(d));
  const notes: string[] = [];
  const exceptions = x.exceptions.map((e) => ({ ...e, label: `${formatRange(e.period)}: ${e.reason}` }));
  const now = x.now ?? new Date();
  const newest = x.newestCollection ?? x.lastUpdate;
  // Staleness matters only while the period is still being collected (it ends within the stale window).
  if (newest && Date.parse(`${x.range.end}T23:59:59Z`) > Date.parse(newest)) {
    const ageDays = (now.getTime() - Date.parse(newest)) / 86_400_000;
    // Worded from the last update only, so a saved report doesn't change every day while the source stays stale.
    if (ageDays > x.settings.stale_after_days) exceptions.unshift({ source: "Shopify order lines", period: x.range, at: newest,
      reason: `No successful collection since ${newest.slice(0, 10)}; figures after that may be missing.`, label: "" });
  }
  for (const e of exceptions) if (!e.label) e.label = e.reason;
  const base = { period: { ...x.range, label: formatRange(x.range) }, last_update: x.lastUpdate, missing_days: ranges(missingDays).map(formatRange), exceptions,
    rules: x.settings.corporate_channels.map((c) => ({ label: c.label, channel: c.channel, verified: !!c.verified_on, verified_on: c.verified_on })) };
  if (!covered.size) {
    return { ...base, status: "missing" as const, note: `No reconciled Shopify order lines for ${formatRange(x.range)} yet, so nothing is shown (not zero).`,
      groups: null, coverage: null, unclassified: null, excluded: null, top_products: null, corporate: null, classification: null, notes };
  }
  const lines = x.lines.filter((l) => covered.has(l.day));
  const groups = new Map<string, Agg>(Object.keys(REVENUE_GROUPS).map((g) => [g, agg()]));
  const reasons = new Map<UnclassifiedReason, Agg>();
  const service = agg(); const excludedCh = new Map<string, number>();
  const byVariant = new Map<string, Agg & { group: string; title: string | null }>();
  let productNet = 0, productGross = 0, productReversals = 0, classifiedNet = 0;
  const classOf = new Map<StoredLine, LineClass>();
  for (const l of lines) {
    const c = classifyLine(l, x.catalog, x.settings);
    classOf.set(l, c);
    if (c.kind === "excluded_channel") { excludedCh.set(l.sales_channel, (excludedCh.get(l.sales_channel) ?? 0) + l.total); continue; }
    if (c.kind === "not_product") continue;
    if (c.kind === "service") { addAgg(service, l); continue; }
    productNet += l.net; productGross += l.gross; productReversals += l.reversals;
    if (c.kind === "classified") {
      classifiedNet += l.net; addAgg(groups.get(c.group)!, l);
      if ((GIFT_GROUPS as readonly string[]).includes(c.group)) {
        const k = c.variant.variant_id;
        const v = byVariant.get(k) ?? byVariant.set(k, { ...agg(), group: c.group, title: c.variant.title }).get(k)!;
        addAgg(v, l);
      }
    } else {
      addAgg(groups.get("unclassified")!, l);
      addAgg(reasons.get(c.reason) ?? reasons.set(c.reason, agg()).get(c.reason)!, l);
    }
  }
  // Coverage by revenue. A percentage of net revenue misleads when net is not positive or returns dominate the period.
  const misleading = productNet <= 0 || Math.abs(productReversals) > 0.5 * productGross;
  const coverage = {
    product_net: r2(productNet), classified_net: r2(classifiedNet), unclassified_net: r2(productNet - classifiedNet),
    share: misleading ? null : Math.round((classifiedNet / productNet) * 1000) / 1000,
    note: misleading ? "Share unavailable: returns or negative net revenue would make a percentage misleading. The amounts are shown instead." : null,
  };

  // Corporate orders: identified only by verified corporate marketplace channels. Each order once, in the period of its
  // first sale; its later refunds and edits still adjust revenue on the day they happen.
  const verified = new Map(x.settings.corporate_channels.filter((c) => c.verified_on).map((c) => [c.channel, c]));
  const pending = new Map(x.settings.corporate_channels.filter((c) => !c.verified_on).map((c) => [c.channel, c]));
  type Ord = { rule: string; giftNet: number; productNet: number; shipping: number; taxes: number; total: number; units: Agg };
  const orders = new Map<string, Ord>(), pendingOrders = new Map<string, { label: string; net: number }>();
  for (const l of lines) {
    const c = classOf.get(l)!;
    if (c.kind === "excluded_channel") continue;
    const rule = verified.get(l.sales_channel);
    if (!rule) {
      const p = pending.get(l.sales_channel);
      if (p) { const o = pendingOrders.get(l.order_name) ?? pendingOrders.set(l.order_name, { label: p.label, net: 0 }).get(l.order_name)!; if (l.line_type === "product") o.net += l.net; }
      continue;
    }
    const o = orders.get(l.order_name) ?? orders.set(l.order_name, { rule: rule.label, giftNet: 0, productNet: 0, shipping: 0, taxes: 0, total: 0, units: agg() }).get(l.order_name)!;
    // The whole order as paid: every line's total sales (products of any group, service lines, shipping, taxes).
    o.shipping += l.shipping; o.taxes += l.taxes; o.total += l.total;
    if (l.line_type === "product") {
      o.productNet += l.net;
      if (c.kind === "classified" && (GIFT_GROUPS as readonly string[]).includes(c.group)) { o.giftNet += l.net; addAgg(o.units, l); }
    }
  }
  const inRange = (order: string) => { const d = x.firstSaleDay.get(order); return !!d && d >= x.range.start && d <= x.range.end; };
  const byRule = new Map<string, number>();
  const corp = { orders: 0, gift_product_net: 0, order_product_net: 0, order_shipping: 0, order_taxes: 0, order_total: 0, units: agg() };
  for (const [name, o] of orders) {
    if (inRange(name)) { corp.orders++; byRule.set(o.rule, (byRule.get(o.rule) ?? 0) + 1); }
    corp.gift_product_net += o.giftNet; corp.order_product_net += o.productNet; corp.order_shipping += o.shipping; corp.order_taxes += o.taxes; corp.order_total += o.total;
    corp.units.net += o.units.net; corp.units.units_ordered += o.units.units_ordered; corp.units.units_reversed += o.units.units_reversed; corp.units.net_units += o.units.net_units;
  }
  if (!verified.size) notes.push(pending.size
    ? "No corporate marketplace channel is verified yet, so no orders are counted as corporate. Orders from channels awaiting verification are listed separately."
    : "No corporate order rules are set, so no orders are identified as corporate.");
  if (missingDays.length) notes.push(`Figures cover ${covered.size} of ${days.length} days; ${ranges(missingDays).map(formatRange).join(", ")} ${missingDays.length === 1 ? "is" : "are"} missing and not counted as zero.`);

  const pendingList = [...new Set([...pendingOrders.values()].map((p) => p.label))].map((label) => {
    const os = [...pendingOrders.entries()].filter(([, p]) => p.label === label);
    return { label, orders: os.filter(([n]) => inRange(n)).length, product_net: r2(os.reduce((a, [, p]) => a + p.net, 0)) };
  });
  return {
    ...base,
    status: missingDays.length ? "incomplete" as const : "complete" as const,
    note: null,
    groups: Object.entries(REVENUE_GROUPS).map(([g, label]) => ({ group: g, label, gift: (GIFT_GROUPS as readonly string[]).includes(g), ...fin(groups.get(g)!) })),
    coverage,
    unclassified: [...reasons.entries()].map(([r, a]) => ({ reason: r, label: REASON_LABELS[r], ...fin(a) })).sort((a, b) => b.net - a.net),
    excluded: { service_lines: fin(service), channels: [...excludedCh.entries()].map(([channel, total]) => ({ channel, total_sales: r2(total) })) },
    top_products: [...byVariant.entries()].map(([variant_id, v]) => ({ variant_id, title: v.title, group: v.group, ...fin(v) }))
      .sort((a, b) => b.net - a.net).slice(0, 10),
    corporate: {
      orders: corp.orders, by_rule: [...byRule.entries()].map(([label, n]) => ({ label, orders: n })),
      gift_product_net: r2(corp.gift_product_net),
      order_product_net: r2(corp.order_product_net), order_shipping: r2(corp.order_shipping), order_taxes: r2(corp.order_taxes),
      order_total: r2(corp.order_total),
      gift_units: { units_ordered: corp.units.units_ordered, units_reversed: corp.units.units_reversed, net_units: corp.units.net_units },
      pending_verification: pendingList,
    },
    // Sales and classification change separately: new sales never reclassify, and a new catalog version reclassifies
    // every period automatically as a labelled classification revision.
    classification: x.classification ? { ...x.classification,
      label: `Classified with Gift Catalog version ${x.classification.catalog_version} (classification revision ${x.classification.revision}, applied automatically ${x.classification.applied_on})` } : null,
    notes,
  };
}
export type GiftSalesSection = ReturnType<typeof giftSalesSection>;
