// Reads the two team reporting spreadsheets that hold correct figures by calendar day and by calendar month:
//   - a daily workbook: one tab per month, a row per channel, two columns per day (revenue, then order count);
//   - a monthly scorecard: one tab per year, with one month-total column per month.
// Both are read only. Each month becomes one submission per business; only figures actually present are sent.
//
// Which rows and columns hold which figure (the layout) is private team configuration and is passed in by the caller
// (see `ScorecardLayout`). Daily row matchers, `monthTotal`, section headings and `adPlatformRow` are case-insensitive
// regular expression sources; other monthly rows are exact "<section key>|<row label, lower-case>" keys. Tests use an
// invented layout.
import type { Sheet, Cell } from "./calendarParse";
import { daysInMonth } from "./dates";

export type MetricObs = { metric: string; scope: string; scope_label?: string; period_start: string; period_end: string; granularity: "day" | "week" | "month"; value: number };
export type MonthBatch = { business: "sb" | "p2s"; month: string; observations: MetricObs[]; notes: string[] };
/** One Saturday–Friday week column of the scorecard (start/end are the week's dates). */
export type WeekBatch = { business: "sb" | "p2s"; start: string; end: string; observations: MetricObs[]; notes: string[] };

/** `row`: a regular expression source in `daily`, an exact key in `monthly`. */
type Channel = { scope: string; row: string; label: string };
export type ScorecardLayout = {
  /** Display labels for the two business totals. */
  totals: { sb: string; p2s: string };
  daily: {
    /** First-column row that ends the figures. */
    end: string;
    /** First-column rows that start a section left out of every total. */
    excludedSections: string[];
    /** First-column row that starts the second business's section. */
    p2sSection: string;
    /** Row whose revenue cell marks a day as reported. */
    reportedRow: string;
    /** Rows also sent as channels of the first business. */
    channels: Channel[];
  };
  monthly: {
    /** Header-row (4th row) label of a month-total column; the 3rd row starts with the month's 3-letter name. */
    monthTotal: string;
    /** First-column section headings and the key each one is stored under. */
    sections: { key: string; heading: string }[];
    /** Row (section key + second-column label, lower-case) with the all-business revenue. */
    revenueAll: string;
    /** Rows subtracted from `revenueAll` (blank counts as 0). */
    revenueExcluded: string[];
    /** The second business's revenue row; also subtracted. A blank cell means the month is not final. */
    p2sRevenue: string;
    channels: Channel[];
    funnel: { metric: string; row: string }[];
    /** Section key of the ad rows and the pattern of a per-platform row label (group 1 = platform name). */
    adSection: string;
    adPlatformRow: string;
    /** The first business's ad total row, and the second business's ad row and its label. */
    adTotal: string;
    p2sAd: string;
    p2sAdLabel: string;
  };
};

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n: number) => String(n).padStart(2, "0");
const label = (c: Cell) => (c === null || c === undefined ? "" : String(c)).replace(/\s+/g, " ").trim();
const rx = (source: string) => new RegExp(source, "i");
/** A number from a cell: numbers as they are, "$1,234.50" style text, blanks and errors as null. */
export function amount(c: Cell): number | null {
  if (typeof c === "number") return Number.isFinite(c) ? c : null;
  if (typeof c !== "string") return null;
  const t = c.trim().replace(/[$\s]/g, "");
  if (!/^-?[\d,]*\.?\d+$/.test(t)) return null;
  const v = Number(t.replace(/,/g, ""));
  return Number.isFinite(v) ? v : null;
}
const round2 = (v: number) => Math.round(v * 100) / 100;

/** Checks a layout loaded from private configuration; returns a list of problems (empty when usable). */
export function layoutProblems(l: unknown): string[] {
  const p: string[] = [];
  const o = l as any;
  const text = (v: unknown, path: string) => { if (typeof v !== "string" || !v.trim()) p.push(path); };
  const pattern = (v: unknown, path: string) => { text(v, path); if (typeof v === "string") { try { rx(v); } catch { p.push(path); } } };
  const list = (v: unknown, path: string, each: (x: any, at: string) => void) => (Array.isArray(v) ? v.forEach((x, i) => each(x, `${path}[${i}]`)) : p.push(path));
  if (!o || typeof o !== "object") return ["layout"];
  text(o.totals?.sb, "totals.sb"); text(o.totals?.p2s, "totals.p2s");
  const d = o.daily, m = o.monthly;
  if (!d) p.push("daily"); else {
    pattern(d.end, "daily.end"); pattern(d.p2sSection, "daily.p2sSection"); pattern(d.reportedRow, "daily.reportedRow");
    list(d.excludedSections, "daily.excludedSections", (x, at) => pattern(x, at));
    list(d.channels, "daily.channels", (x, at) => { text(x?.scope, `${at}.scope`); pattern(x?.row, `${at}.row`); text(x?.label, `${at}.label`); });
  }
  if (!m) p.push("monthly"); else {
    pattern(m.monthTotal, "monthly.monthTotal"); pattern(m.adPlatformRow, "monthly.adPlatformRow");
    for (const k of ["revenueAll", "p2sRevenue", "adSection", "adTotal", "p2sAd", "p2sAdLabel"]) text(m[k], `monthly.${k}`);
    list(m.sections, "monthly.sections", (x, at) => { text(x?.key, `${at}.key`); pattern(x?.heading, `${at}.heading`); });
    list(m.revenueExcluded, "monthly.revenueExcluded", (x, at) => text(x, at));
    list(m.funnel, "monthly.funnel", (x, at) => { text(x?.metric, `${at}.metric`); text(x?.row, `${at}.row`); });
    list(m.channels, "monthly.channels", (x, at) => { text(x?.scope, `${at}.scope`); text(x?.row, `${at}.row`); text(x?.label, `${at}.label`); });
  }
  return p;
}

/** "October  2026", "Sep 2024" → { y, m }, or null for other tabs. */
export function monthTab(name: string) {
  const m = /^([A-Za-z]{3,9})\s+(\d{4})$/.exec(name.trim());
  if (!m) return null;
  const mon = MONTHS[m[1].slice(0, 3).toLowerCase()];
  return mon ? { y: Number(m[2]), m: mon } : null;
}

/**
 * Daily workbook → daily revenue and orders.
 * First business: every channel row before the first other section (its sum is "all"; the layout's channels are also
 * sent one by one). Excluded sections are left out. Second business: the rows of its own section.
 * A day counts as reported once the layout's reported row has a revenue number. Blank channel cells on a reported day are 0.
 */
export function parseDailyAnalytics(sheets: Sheet[], layout: ScorecardLayout, opts: { fromYear?: number; through: string }): MonthBatch[] {
  const L = layout.daily;
  const end = rx(L.end), p2sStart = rx(L.p2sSection), reported = rx(L.reportedRow), excluded = L.excludedSections.map(rx);
  const out: MonthBatch[] = [];
  for (const sh of sheets) {
    const tab = monthTab(sh.name);
    if (!tab || tab.y < (opts.fromYear ?? 2024)) continue;
    const head = sh.rows.findIndex((r) => amount(r?.[1]) === 1 && amount(r?.[3]) === 2);
    if (head < 0) continue;
    type Row = { label: string; cells: Cell[] };
    const sections: Record<"sb" | "excluded" | "p2s", Row[]> = { sb: [], excluded: [], p2s: [] };
    let sec: "sb" | "excluded" | "p2s" = "sb";
    for (let i = head + 1; i < sh.rows.length; i++) {
      const r = sh.rows[i] ?? [], l = label(r[0]);
      if (!l) continue;
      if (end.test(l)) break;
      if (excluded.some((e) => e.test(l))) { sec = "excluded"; continue; }
      if (p2sStart.test(l)) { sec = "p2s"; continue; }
      sections[sec].push({ label: l, cells: r });
    }
    const sbNotes: string[] = [], p2sNotes: string[] = [];
    const sb: MetricObs[] = [], p2s: MetricObs[] = [];
    const ym = `${tab.y}-${pad(tab.m)}`;
    for (let d = 1; d <= daysInMonth(tab.y, tab.m); d++) {
      const day = `${ym}-${pad(d)}`;
      if (day > opts.through) break;
      const col = 1 + (d - 1) * 2;
      const rep = sections.sb.find((r) => reported.test(r.label));
      if (!rep || amount(rep.cells[col]) === null) continue;
      const sum = (rows: Row[], k: 0 | 1) => round2(rows.reduce((a, r) => a + (amount(r.cells[col + k]) ?? 0), 0));
      const add = (arr: MetricObs[], metric: string, scope: string, value: number, scope_label?: string) =>
        arr.push({ metric, scope, scope_label, period_start: day, period_end: day, granularity: "day", value });
      add(sb, "revenue", "all", sum(sections.sb, 0), layout.totals.sb);
      add(sb, "orders", "all", sum(sections.sb, 1), layout.totals.sb);
      const blankOrders = sections.sb.filter((r) => (amount(r.cells[col]) ?? 0) > 0 && amount(r.cells[col + 1]) === null).map((r) => r.label);
      if (blankOrders.length) sbNotes.push(`${day}: no order count for ${blankOrders.join(", ")}`);
      for (const ch of L.channels) {
        const re = rx(ch.row);
        const row = sections.sb.find((r) => re.test(r.label));
        if (!row) continue;
        add(sb, "revenue", ch.scope, round2(amount(row.cells[col]) ?? 0), ch.label);
        add(sb, "orders", ch.scope, round2(amount(row.cells[col + 1]) ?? 0), ch.label);
      }
      if (sections.p2s.length && sections.p2s.some((r) => amount(r.cells[col]) !== null)) {
        add(p2s, "revenue", "all", sum(sections.p2s, 0), layout.totals.p2s);
        add(p2s, "orders", "all", sum(sections.p2s, 1), layout.totals.p2s);
      }
    }
    if (sb.length) out.push({ business: "sb", month: ym, observations: sb, notes: sbNotes });
    if (p2s.length) out.push({ business: "p2s", month: ym, observations: p2s, notes: p2sNotes });
  }
  return out;
}

/** Ad platform name ("google", "facebook", "meta"…) → the platform key used for campaigns, and a label. Aliases share a key. */
const KNOWN_PLATFORMS: Record<string, { key: string; label: string }> = {
  google: { key: "google", label: "Google Ads" }, facebook: { key: "facebook", label: "Meta (Facebook) Ads" }, meta: { key: "facebook", label: "Meta (Facebook) Ads" },
  amazon: { key: "amazon", label: "Amazon Ads" }, etsy: { key: "etsy", label: "Etsy Ads" }, tiktok: { key: "tiktok", label: "TikTok Ads" },
};
export function adPlatform(name: string): { key: string; label: string } | null {
  const n = name.trim().toLowerCase();
  if (KNOWN_PLATFORMS[n]) return KNOWN_PLATFORMS[n];
  const key = n.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 30);
  if (key.length < 2 || key === "total") return null;
  return { key, label: `${name.trim().replace(/\b\w/g, (c) => c.toUpperCase())} Ads` };
}

/** Reads one scorecard column into "<section key>|<row label, lower-case>" → number (blank / error → null). */
function readColumn(rows: Cell[][], c: number, sections: { key: string; re: RegExp }[]) {
  let section = "";
  const val: Record<string, number | null> = {};
  const rowName: Record<string, string> = {};
  for (const row of rows) {
    const a = label(row?.[0]), b = label(row?.[1]);
    if (a) section = sections.find((s) => s.re.test(a))?.key ?? a.toLowerCase();
    if (!b) continue;
    val[`${section}|${b.toLowerCase()}`] = amount(row[c]);
    rowName[`${section}|${b.toLowerCase()}`] = b;
  }
  return { val, rowName };
}

/**
 * Ad spend from one column: one figure per platform (rows naming the same platform must agree, else that platform is
 * left out and noted), the first business's total (only when a platform row is filled: the total is a formula that
 * shows 0 for an empty column) and the second business's ad row.
 */
function adSpend(L: ScorecardLayout["monthly"], col: { val: Record<string, number | null>; rowName: Record<string, string> }, adRow: RegExp, when: string) {
  const platforms: { scope: string; label: string; v: number }[] = [];
  const notes: string[] = [];
  let anyPlatform = false;
  const byKey = new Map<string, { label: string; filled: { row: string; v: number }[] }>();
  const prefix = `${L.adSection}|`;
  for (const [k, v] of Object.entries(col.val)) {
    if (!k.startsWith(prefix)) continue;
    const m = adRow.exec(k.slice(prefix.length));
    if (!m) continue;
    const p = adPlatform(m[1]);
    if (!p) continue;
    const g = byKey.get(p.key) ?? { label: p.label, filled: [] };
    byKey.set(p.key, g);
    if (v !== null && v !== undefined) { g.filled.push({ row: col.rowName[k] ?? k, v }); anyPlatform = true; }
  }
  for (const [key, g] of byKey) {
    if (!g.filled.length) continue;
    const first = g.filled[0].v;
    if (g.filled.every((x) => Math.abs(x.v - first) < 0.005)) platforms.push({ scope: `platform:${key}`, label: g.label, v: first });
    else notes.push(`${g.label} for ${when} left out: the scorecard rows disagree (${g.filled.map((x) => `${x.row} ${x.v}`).join(" vs ")}). Keep one row filled for this platform.`);
  }
  const total = anyPlatform ? col.val[L.adTotal] : null;
  return { platforms, total: total ?? null, p2s: col.val[L.p2sAd] ?? null, notes };
}

/**
 * Monthly scorecard → month totals, for months that have ended and have an all-business revenue figure.
 * Revenue (first business = all minus the excluded and second-business rows; layout channels; second business), the
 * funnel rates, and ad spend (first-business total and per platform; second business). Blank and error cells are
 * skipped, never sent as zero.
 */
export function parseEosMonths(sheets: Sheet[], layout: ScorecardLayout, opts: { fromYear?: number; today: string }): MonthBatch[] {
  const L = layout.monthly;
  const monthTotal = rx(L.monthTotal), sections = L.sections.map((s) => ({ key: s.key, re: rx(s.heading) })), adRow = rx(L.adPlatformRow);
  const out: MonthBatch[] = [];
  for (const sh of sheets) {
    if (!/^\d{4}$/.test(sh.name.trim())) continue;
    const year = Number(sh.name.trim());
    if (year < (opts.fromYear ?? 2024)) continue;
    const r3 = sh.rows[2] ?? [], r4 = sh.rows[3] ?? [];
    const width = Math.max(r3.length, r4.length);
    for (let c = 0; c < width; c++) {
      if (!monthTotal.test(label(r4[c]))) continue;
      const mm = /^([A-Za-z]{3})/.exec(label(r3[c]));
      const mon = mm ? MONTHS[mm[1].toLowerCase()] : undefined;
      if (!mon) continue;
      const start = `${year}-${pad(mon)}-01`, end = `${year}-${pad(mon)}-${pad(daysInMonth(year, mon))}`;
      if (end >= opts.today) continue;                       // the month has not ended: its column is not final
      const col = readColumn(sh.rows, c, sections), val = col.val;
      const all = val[L.revenueAll];
      if (all === null || all === undefined) continue;
      const sb: MetricObs[] = [], p2s: MetricObs[] = [];
      const add = (arr: MetricObs[], metric: string, scope: string, v: number | null | undefined, scope_label?: string) => {
        if (v === null || v === undefined) return;
        arr.push({ metric, scope, scope_label, period_start: start, period_end: end, granularity: "month", value: metric.endsWith("_rate") ? v : round2(v) });
      };
      const excludedRev = L.revenueExcluded.reduce((a, k) => a + (val[k] ?? 0), 0), p2sRev = val[L.p2sRevenue];
      // Years before the second business was added have no row for it (0); a row left blank means the month isn't final.
      if (p2sRev !== null) add(sb, "revenue", "all", all - excludedRev - (p2sRev ?? 0), layout.totals.sb);
      for (const ch of L.channels) add(sb, "revenue", ch.scope, val[ch.row], ch.label);
      for (const f of L.funnel) add(sb, f.metric, "all", val[f.row]);
      // Every per-platform ad row is that platform's month spend; rows naming the same platform give ONE total.
      const ads = adSpend(L, col, adRow, start.slice(0, 7));
      const notes = ads.notes;
      for (const p of ads.platforms) add(sb, "ad_spend", p.scope, p.v, p.label);
      add(sb, "ad_spend", "all", ads.total, layout.totals.sb);
      add(p2s, "revenue", "all", p2sRev, layout.totals.p2s);
      add(p2s, "ad_spend", "all", ads.p2s, L.p2sAdLabel);
      const month = start.slice(0, 7);
      if (sb.length) out.push({ business: "sb", month, observations: sb, notes });
      if (p2s.length) out.push({ business: "p2s", month, observations: p2s, notes: [] });
    }
  }
  return out;
}

const WEEK_HEADER = /^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})\s*[-–]\s*(?:([A-Za-z]{3})[a-z]*\.?\s+)?(\d{1,2})$/;
const iso = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const dayNo = (s: string) => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10))) / 86400000;

/**
 * "Oct 31 - Nov 6", "Nov 7 - 13" (4th row) under a month group (3rd row, e.g. "NOV") → the week's dates, or null.
 * The year comes from the tab; a week across New Year takes its year from the month group it sits under.
 * Only 7-day spans are weeks (anything else is not a reporting week and is skipped).
 */
export function weekHeader(text: string, tabYear: number, groupMonth: number | null) {
  const m = WEEK_HEADER.exec(text.replace(/\s+/g, " ").trim());
  if (!m) return null;
  const m1 = MONTHS[m[1].toLowerCase()], m2 = m[3] ? MONTHS[m[3].toLowerCase()] : m1;
  if (!m1 || !m2) return null;
  const d1 = Number(m[2]), d2 = Number(m[4]);
  let y1 = tabYear, y2 = tabYear;
  if (m1 === 12 && m2 === 1) { if (groupMonth === 1) y1 = tabYear - 1; else y2 = tabYear + 1; }
  if (d1 > daysInMonth(y1, m1) || d2 > daysInMonth(y2, m2) || d1 < 1 || d2 < 1) return null;
  const start = iso(y1, m1, d1), end = iso(y2, m2, d2);
  return dayNo(end) - dayNo(start) === 6 ? { start, end } : null;
}

/**
 * Scorecard week columns → weekly figures, for weeks that have ended: the funnel rates as reported and ad spend
 * (first-business total and per platform; second business). These fill weeks the weekly report submission has not
 * sent; where both have the same week, the dashboard uses the submission. The first business's revenue is not read from
 * week columns (daily figures cover it); the second business's is, for its revenue ÷ ad spend. Blank and error cells are skipped, never sent as zero.
 */
export function parseEosWeeks(sheets: Sheet[], layout: ScorecardLayout, opts: { fromYear?: number; today: string }): WeekBatch[] {
  const L = layout.monthly;
  const monthTotal = rx(L.monthTotal), sections = L.sections.map((s) => ({ key: s.key, re: rx(s.heading) })), adRow = rx(L.adPlatformRow);
  const out: WeekBatch[] = [];
  const seen = new Set<string>();
  for (const sh of sheets) {
    if (!/^\d{4}$/.test(sh.name.trim())) continue;
    const year = Number(sh.name.trim());
    if (year < (opts.fromYear ?? 2024)) continue;
    const r3 = sh.rows[2] ?? [], r4 = sh.rows[3] ?? [];
    const width = Math.max(r3.length, r4.length);
    let group: number | null = null;
    for (let c = 0; c < width; c++) {
      const g = /^([A-Za-z]{3})/.exec(label(r3[c]));
      if (g && MONTHS[g[1].toLowerCase()]) group = MONTHS[g[1].toLowerCase()];
      if (monthTotal.test(label(r4[c]))) continue;
      const w = weekHeader(label(r4[c]), year, group);
      if (!w || w.end >= opts.today || seen.has(w.start)) continue;   // the week has not ended: its column is not final
      seen.add(w.start);
      const col = readColumn(sh.rows, c, sections);
      const sb: MetricObs[] = [], p2s: MetricObs[] = [];
      const add = (arr: MetricObs[], metric: string, scope: string, v: number | null | undefined, scope_label?: string) => {
        if (v === null || v === undefined) return;
        arr.push({ metric, scope, scope_label, period_start: w.start, period_end: w.end, granularity: "week", value: metric.endsWith("_rate") ? v : round2(v) });
      };
      for (const f of L.funnel) add(sb, f.metric, "all", col.val[f.row]);
      const ads = adSpend(L, col, adRow, `${w.start} to ${w.end}`);
      for (const p of ads.platforms) add(sb, "ad_spend", p.scope, p.v, p.label);
      add(sb, "ad_spend", "all", ads.total, layout.totals.sb);
      add(p2s, "ad_spend", "all", ads.p2s, L.p2sAdLabel);
      // The second business's revenue too, so its revenue ÷ ad spend can be read from the scorecard for the same weeks.
      add(p2s, "revenue", "all", col.val[L.p2sRevenue], layout.totals.p2s);
      if (sb.length) out.push({ business: "sb", start: w.start, end: w.end, observations: sb, notes: ads.notes });
      if (p2s.length) out.push({ business: "p2s", start: w.start, end: w.end, observations: p2s, notes: [] });
    }
  }
  return out;
}
