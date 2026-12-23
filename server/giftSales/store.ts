// Gift sales: ingestion from the collector (own credential, no session), private settings, automatic classification
// revisions, and the report section's data. The checks themselves are pure (shared/giftSales.ts).
//   GIFT_SALES_INGEST_SECRET   the collector's revocable credential (min 32 chars). Unset = ingestion closed.
//
// POST /api/gift-sales/v1/batches   { schema_version: 1, run_id, period: {start, end}, timezone, currency, collected_at,
//                                     lines_csv, day_totals_csv }
//   → 200 accepted | 200 unchanged (same content already stored) | 422 rejected (problems listed; nothing stored)
// POST /api/gift-sales/v1/failures  { run_id, period, stage, reason }   collector-side failure (sign-in, download, …)
// Every rejection or failure is an exception with source, period and reason; it closes itself only when a collection
// newer than the exception reconciles for all its days. The last reconciled data always stays in place.
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type pg from "pg";
import { query, one, tx } from "../db";
import { HttpError, json, readJson } from "../http";
import { hit } from "../rateLimit";
import { addDays, dayCount, eachDay, isIsoDate, todayIn, type DateRange } from "../../shared/dates";
import {
  checkBatch, checkSettings, lineKey, giftSalesSection, DEFAULT_SETTINGS, MEASURES, type OrderLine, type DayTotal, GIFT_SALES_CURRENCY, GIFT_SALES_MAX_DAYS, GIFT_SALES_SOURCE_ID,
  GIFT_SALES_TZ, type CatalogAt, type CatalogVariant, type GiftSalesSettings, type StoredLine,
} from "../../shared/giftSales";
import { currentVersion } from "../giftCatalog/store";
import type { RevenueGroup } from "../../shared/giftVocabulary";

const SOURCE_LABEL = "Shopify order lines";
const isoDate = z.string().refine(isIsoDate, "must be YYYY-MM-DD");
const periodSchema = z.object({ start: isoDate, end: isoDate }).refine((p) => p.end >= p.start, "period end is before start");
const runId = z.string().regex(/^[A-Za-z0-9_.:-]{3,120}$/);
const batchSchema = z.object({
  schema_version: z.literal(1),
  run_id: runId,
  period: periodSchema,
  timezone: z.string(),
  currency: z.string(),
  collected_at: z.string().datetime({ offset: true }),
  lines_csv: z.string().max(4_000_000),
  day_totals_csv: z.string().max(400_000),
  check_only: z.boolean().optional(),           // release check: run every check, store nothing, raise nothing
});
const failureSchema = z.object({
  run_id: runId, period: periodSchema,
  stage: z.enum(["sign_in", "download", "check", "upload", "other"]),
  reason: z.string().trim().min(3).max(500),
});

function authenticate(req: Request) {
  const want = process.env.GIFT_SALES_INGEST_SECRET ?? "";
  if (want.length < 32) throw new HttpError(503, "not_configured", "Gift sales ingestion is not configured.");
  const m = /^Bearer (.{32,200})$/.exec(req.headers.get("authorization") ?? "");
  const a = createHash("sha256").update(m ? m[1] : "").digest(), b = createHash("sha256").update(want).digest();
  if (!m || !timingSafeEqual(a, b)) throw new HttpError(401, "unauthorized", "A valid gift sales credential is required.");
}

export async function loadSettings(db?: pg.PoolClient): Promise<GiftSalesSettings> {
  const r = await one<{ config: unknown }>("select config from source_connections where id = $1", [GIFT_SALES_SOURCE_ID], db);
  const c = checkSettings({ ...DEFAULT_SETTINGS, ...((r?.config as object) ?? {}) });
  return c.ok ? c.value : DEFAULT_SETTINGS;
}
export async function saveSettings(v: unknown) {
  const c = checkSettings(v);
  if (!c.ok) throw new HttpError(422, "invalid_settings", c.problems.join(" "));
  await query("update source_connections set config = $2, updated_at = now() where id = $1", [GIFT_SALES_SOURCE_ID, JSON.stringify(c.value)]);
  return c.value;
}

/** Records (or bumps) an open exception and marks the source failing. */
export async function raiseException(stage: string, period: DateRange, reason: string, detail: unknown = {}, db?: pg.PoolClient) {
  await query(
    `insert into gift_sales_exceptions (source, stage, period_start, period_end, reason, detail) values ($1,$2,$3,$4,$5,$6)
     on conflict (source, stage, period_start, period_end, reason) where resolved_at is null
     do update set last_seen = now(), occurrences = gift_sales_exceptions.occurrences + 1, detail = excluded.detail`,
    [SOURCE_LABEL, stage, period.start, period.end, reason.slice(0, 500), JSON.stringify(detail)], db);
  await query("update source_connections set status = 'failing', last_failure_at = now(), last_error = $2, updated_at = now() where id = $1",
    [GIFT_SALES_SOURCE_ID, `${period.start} – ${period.end}: ${reason}`.slice(0, 500)], db);
}

/** A day's content: its lines and its day totals, independent of row order. */
function dayHashes(lines: OrderLine[], totals: DayTotal[], days: string[]) {
  const m = (x: any) => MEASURES.map((k) => Number(x[k]).toFixed(2)).join(",");
  const out = new Map<string, string>();
  for (const d of days) {
    const ls = lines.filter((l) => l.day === d).map((l) => `${lineKey(l)}=${m(l)}`).sort();
    const ts = totals.filter((t) => t.day === d).map((t) => `${t.sales_channel}=${m(t)}`).sort();
    out.set(d, createHash("sha256").update(JSON.stringify([ls, ts])).digest("hex"));
  }
  return out;
}

export async function ingestBatch(body: unknown) {
  const parsed = batchSchema.safeParse(body);
  if (!parsed.success) throw new HttpError(422, "invalid_batch", "The batch is not valid.", parsed.error.issues.slice(0, 10).map((i) => ({ field: i.path.join("."), message: i.message })));
  const b = parsed.data, period = b.period;
  const collectedDay = todayIn(GIFT_SALES_TZ, new Date(Date.parse(b.collected_at)));
  // Same dates, currency, timezone and sales definitions as the main report; finished days only (a day still in
  // progress would later look like a correction of itself).
  const pre = [
    b.timezone !== GIFT_SALES_TZ ? `Timezone must be ${GIFT_SALES_TZ} (the store's reporting timezone), not ${b.timezone}.` : "",
    b.currency !== GIFT_SALES_CURRENCY ? `Currency must be ${GIFT_SALES_CURRENCY}, not ${b.currency}.` : "",
    dayCount(period) > GIFT_SALES_MAX_DAYS ? `A batch covers at most ${GIFT_SALES_MAX_DAYS} days.` : "",
    period.end >= collectedDay ? `The period must end before the day it was collected (${collectedDay}, store time): a day still in progress is incomplete.` : "",
  ].filter(Boolean);
  const checked = pre.length ? null : checkBatch({ linesCsv: b.lines_csv, dayTotalsCsv: b.day_totals_csv, period });
  const problems = pre.length ? pre : checked && !checked.ok ? checked.problems : [];

  if (b.check_only) {
    const ok = !problems.length;
    return { status: 200, body: { outcome: "checked", ok, problems, rows: checked?.ok ? checked.lines.length : null,
      reconciliation: checked && "reconciliation" in checked && checked.reconciliation ? { days: checked.reconciliation.days.length, checked: checked.reconciliation.checked, totals: checked.reconciliation.totals, warnings: checked.reconciliation.warnings } : null,
      message: ok ? "Every check passed. Nothing was stored (check only)." : "Checks failed. Nothing was stored (check only)." } };
  }
  const hash = contentHash(b);
  if (!checked || !checked.ok) {
    await tx(async (c) => {
      const seen = (await c.query("select 1 from gift_sales_batches where status = 'rejected' and content_hash = $1 and period_start = $2 and period_end = $3", [hash, period.start, period.end])).rows.length;
      if (!seen) await c.query(
        `insert into gift_sales_batches (run_id, period_start, period_end, timezone, currency, collected_at, content_hash, status, problems, reconciliation)
         values ($1,$2,$3,$4,$5,$6,$7,'rejected',$8,$9)`,
        [b.run_id, period.start, period.end, b.timezone, b.currency, b.collected_at, hash, JSON.stringify(problems), JSON.stringify((checked && "reconciliation" in checked && checked.reconciliation) || {})]);
      await raiseException("check", period, problems[0] ?? "Rejected.", { run_id: b.run_id, problems: problems.slice(0, 10) }, c);
    });
    return { status: 422, body: { outcome: "rejected", problems, message: "Nothing was stored; the last reconciled data stays in place." } };
  }

  const days = eachDay(period);
  const hashes = dayHashes(checked.lines, checked.dayTotals, days);
  const out = await tx(async (c) => {
    // Serialise batches so two uploads for overlapping days settle in collection order.
    await c.query("select pg_advisory_xact_lock(hashtext('gift-sales-ingest'))");
    const owners = new Map((await c.query("select to_char(day,'YYYY-MM-DD') d, batch_id, day_hash, collected_at, confirmed_at from gift_sales_days where day between $1 and $2 for update", [period.start, period.end])).rows.map((r: any) => [r.d, r]));
    const at = new Date(b.collected_at);
    // A later collection already decided these days: it produced or confirmed their content after this one was collected.
    const newer = days.filter((d) => { const o = owners.get(d); return !!o && (new Date(o.collected_at) > at || new Date(o.confirmed_at) > at); });
    const own = days.filter((d) => !newer.includes(d));
    // Compared with what currently owns each day, never with older history: $10 → $20 → $10 is a change back to $10.
    const changed = own.filter((d) => owners.get(d)?.day_hash !== hashes.get(d));
    const same = own.filter((d) => !changed.includes(d));
    for (const d of same) await c.query("update gift_sales_days set confirmed_at = greatest(confirmed_at, $2) where day = $1", [d, b.collected_at]);
    let batchId: string | null = null;
    if (changed.length) {
      batchId = (await c.query(
        `insert into gift_sales_batches (run_id, period_start, period_end, timezone, currency, collected_at, content_hash, status, reconciliation, row_count)
         values ($1,$2,$3,$4,$5,$6,$7,'accepted',$8,$9) returning id`,
        [b.run_id, period.start, period.end, b.timezone, b.currency, b.collected_at, hash, JSON.stringify(checked.reconciliation), checked.lines.length])).rows[0].id;
      const L = checked.lines.filter((l) => changed.includes(l.day));
      const cols = ["batch_id", "line_key", "day", "order_name", "sales_channel", "line_type", "line_type_raw", "product_id", "variant_id", "sku",
        "qty_ordered", "qty_reversed", "net_items", "gross", "discounts", "reversals", "net", "shipping", "taxes", "total"];
      for (let i = 0; i < L.length; i += 500) {
        const vals: unknown[] = [], rows: string[] = [];
        L.slice(i, i + 500).forEach((l, j) => {
          rows.push(`(${cols.map((_, k) => `$${j * cols.length + k + 1}`).join(",")})`);
          vals.push(batchId, lineKey(l), l.day, l.order_name, l.sales_channel, l.line_type, l.line_type_raw, l.product_id, l.variant_id, l.sku,
            l.qty_ordered, l.qty_reversed, l.net_items, l.gross, l.discounts, l.reversals, l.net, l.shipping, l.taxes, l.total);
        });
        await c.query(`insert into gift_sales_lines (${cols.join(",")}) values ${rows.join(",")}`, vals);
      }
      for (const d of changed) {
        await c.query(`insert into gift_sales_days (day, batch_id, day_hash, collected_at, confirmed_at) values ($1,$2,$3,$4,$4)
                       on conflict (day) do update set batch_id = excluded.batch_id, day_hash = excluded.day_hash, collected_at = excluded.collected_at,
                         confirmed_at = excluded.confirmed_at, updated_at = now()`, [d, batchId, hashes.get(d), b.collected_at]);
        await c.query("insert into gift_sales_day_history (day, batch_id, replaced_batch_id) values ($1,$2,$3)", [d, batchId, owners.get(d)?.batch_id ?? null]);
      }
      await c.query("insert into gift_sales_changes (kind, from_day, to_day) values ('sales', $1, $2)", [changed[0], changed[changed.length - 1]]);
    }
    if (own.length) {
      await c.query("update source_connections set status = 'ok', last_success_at = greatest(coalesce(last_success_at, '-infinity'), $2::timestamptz), updated_at = now() where id = $1", [GIFT_SALES_SOURCE_ID, b.collected_at]);
      // An exception closes only when this collection is newer than the exception and covers all its days.
      await c.query(`update gift_sales_exceptions set resolved_at = now()
                      where resolved_at is null and period_start >= $1 and period_end <= $2 and last_seen < $3`, [period.start, period.end, b.collected_at]);
      const open = (await c.query("select count(*)::int n from gift_sales_exceptions where resolved_at is null")).rows[0].n;
      if (!open) await c.query("update source_connections set last_error = null where id = $1", [GIFT_SALES_SOURCE_ID]);
    }
    return { outcome: changed.length ? "accepted" : own.length ? "unchanged" : "superseded", batch_id: batchId, days: changed, confirmed: same, kept_newer: newer };
  });
  await ensureClassificationRevision();
  if (out.outcome === "accepted") await import("../syncJobs").then((m) => m.requestWeeklyReportCheck("gift sales")).catch(() => null);
  const msg = out.outcome === "accepted" ? `Accepted: ${out.days.length} day(s) changed${out.confirmed.length ? `, ${out.confirmed.length} confirmed unchanged` : ""}${out.kept_newer.length ? `, ${out.kept_newer.length} kept newer data` : ""}.`
    : out.outcome === "unchanged" ? "Same content as the current data for every day. Nothing changed."
    : "Every day already has data from a later collection. Nothing changed.";
  return { status: 200, body: { ...out, rows: checked.lines.length, reconciliation: { days: checked.reconciliation.days.length, checked: checked.reconciliation.checked, totals: checked.reconciliation.totals, warnings: checked.reconciliation.warnings }, message: msg } };
}

export async function handleGiftSalesIntake(req: Request, path: string): Promise<Response> {
  await hit({ bucket: "gift-sales-intake", limit: 240, windowSec: 3600 });
  authenticate(req);
  if (req.method !== "POST") throw new HttpError(405, "method_not_allowed", "Method not allowed.");
  if (path === "/gift-sales/v1/batches") {
    const r = await ingestBatch(await readJson(req, 6_000_000));
    return json(r.body, r.status);
  }
  if (path === "/gift-sales/v1/failures") {
    const p = failureSchema.safeParse(await readJson(req, 20_000));
    if (!p.success) throw new HttpError(422, "invalid_failure", "The failure report is not valid.");
    await raiseException(p.data.stage, p.data.period, p.data.reason, { run_id: p.data.run_id });
    return json({ outcome: "recorded" });
  }
  throw new HttpError(404, "not_found", "No such endpoint.");
}

function contentHash(b: { period: DateRange; lines_csv: string; day_totals_csv: string; timezone: string; currency: string }) {
  const norm = (s: string) => s.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trimEnd();
  return createHash("sha256").update(JSON.stringify([b.period.start, b.period.end, b.timezone, b.currency, norm(b.lines_csv), norm(b.day_totals_csv)])).digest("hex");
}

// ------------------------------------------------------------------ classification revisions (automatic)
/**
 * A newer Gift Catalog version becomes a new classification revision for every stored day, automatically. It is
 * recorded as a change, so saved weekly reports get a correction revision that names it. Sales are untouched.
 */
export async function ensureClassificationRevision() {
  const last = await one<{ v: number | null }>("select max(catalog_version) v from gift_sales_class_revisions");
  if (last?.v !== null && last?.v !== undefined && last.v >= (await currentVersion())) return null;   // cheap path, rechecked below
  // Serialised, and both versions re-read inside the lock: a slower request can never add an older version after a
  // newer one, and revisions only ever move forward.
  return tx(async (c) => {
    await c.query("select pg_advisory_xact_lock(hashtext('gift-sales-classification'))");
    const v = Number((await c.query("select coalesce(max(version), 0) v from gift_class_versions")).rows[0].v);
    const have = (await c.query("select max(catalog_version) v from gift_sales_class_revisions")).rows[0].v;
    if (have !== null && Number(have) >= v) return null;
    const r = (await c.query("insert into gift_sales_class_revisions (catalog_version) values ($1) returning revision", [v])).rows[0];
    const span = (await c.query("select to_char(min(day),'YYYY-MM-DD') a, to_char(max(day),'YYYY-MM-DD') b from gift_sales_days")).rows[0];
    if (span?.a) await c.query("insert into gift_sales_changes (kind, from_day, to_day) values ('classification', $1, $2)", [span.a, span.b]);
    return { revision: r.revision as number, catalog_version: v };
  });
}

// ------------------------------------------------------------------ the report section
/**
 * The catalog as it stood at `version`: each variant's newest history row at or before that version is chosen first,
 * then lines are matched against those rows by variant id, or by SKU when exactly one current row carries it and that
 * row marks it unique. An outdated row of a variant can never match.
 */
export async function catalogAt(version: number, variantIds: string[], skus: string[]): Promise<CatalogAt> {
  const rows = await query<{ variant_id: string; product_id: string; effective: any; match: any; sku_rows: number }>(
    `with h as (select distinct on (variant_id) variant_id, product_id, effective, match from gift_class_variant_history
                 where version <= $1 order by variant_id, version desc),
          s as (select match->>'sku' sku, count(*)::int n from h where match->>'sku' is not null group by 1)
     select h.variant_id, h.product_id, h.effective, h.match, coalesce(s.n, 0) sku_rows from h left join s on s.sku = h.match->>'sku'
      where h.variant_id = any($2::text[]) or h.match->>'sku' = any($3::text[])`, [version, variantIds, skus]);
  const byVariant = new Map<string, CatalogVariant>(), bySku = new Map<string, CatalogVariant>();
  for (const r of rows) {
    const sku = r.match?.sku ?? null;
    const v: CatalogVariant = { variant_id: r.variant_id, product_id: r.product_id, revenue_group: (r.effective?.revenue_group ?? "unclassified") as RevenueGroup,
      needs_review: !!r.effective?.needs_review, sku, sku_unique: !!r.match?.sku_unique && r.sku_rows === 1,
      title: [r.match?.product_title, r.match?.variant_title && r.match.variant_title !== "Default Title" ? r.match.variant_title : null].filter(Boolean).join(" – ") || null };
    byVariant.set(v.variant_id, v);
    if (sku && v.sku_unique) bySku.set(sku, v);
  }
  return { version, byVariant, bySku };
}

export async function giftSalesFor(range: DateRange, now = new Date()) {
  await ensureClassificationRevision();
  const settings = await loadSettings();
  const covered = (await query<{ d: string }>("select to_char(day,'YYYY-MM-DD') d from gift_sales_days where day between $1 and $2", [range.start, range.end])).map((r) => r.d);
  const rev = await one<{ revision: number; catalog_version: number; d: string }>(
    "select revision, catalog_version, to_char(created_at at time zone 'UTC','YYYY-MM-DD') d from gift_sales_class_revisions order by catalog_version desc limit 1");
  const lines = await query<StoredLine>(
    `select to_char(l.day,'YYYY-MM-DD') as day, l.order_name, l.sales_channel, l.line_type, l.line_type_raw, l.product_id, l.variant_id, l.sku,
            l.qty_ordered, l.qty_reversed, l.net_items, l.gross::float8 gross, l.discounts::float8 discounts, l.reversals::float8 reversals,
            l.net::float8 net, l.shipping::float8 shipping, l.taxes::float8 taxes, l.total::float8 total
       from gift_sales_days d join gift_sales_lines l on l.batch_id = d.batch_id and l.day = d.day
      where d.day between $1 and $2`, [range.start, range.end]);
  const ps = lines.filter((l) => l.line_type === "product");
  const catalog = await catalogAt(rev?.catalog_version ?? 0, [...new Set(ps.map((l) => l.variant_id).filter(Boolean) as string[])], [...new Set(ps.map((l) => l.sku).filter(Boolean) as string[])]);
  const orders = [...new Set(lines.map((l) => l.order_name))];
  const first = await query<{ order_name: string; d: string }>(
    `select l.order_name, to_char(min(l.day),'YYYY-MM-DD') d from gift_sales_days d join gift_sales_lines l on l.batch_id = d.batch_id and l.day = d.day
      where l.order_name = any($1::text[]) and l.line_type = 'product' and l.qty_ordered > 0 group by l.order_name`, [orders]);
  // The newest collection behind this period's content (a re-read with the same content only confirms it, so this
  // moves only when figures can have changed), and the last successful collection overall for staleness.
  const last = await one<{ at: string | null }>("select to_char(max(collected_at) at time zone 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') at from gift_sales_days where day between $1 and $2", [range.start, range.end]);
  const newest = await one<{ at: string | null }>("select to_char(last_success_at at time zone 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') at from source_connections where id = $1", [GIFT_SALES_SOURCE_ID]);
  const exceptions = await query<{ source: string; s: string; e: string; reason: string; at: string }>(
    `select source, to_char(period_start,'YYYY-MM-DD') s, to_char(period_end,'YYYY-MM-DD') e, reason, to_char(first_seen at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') at
       from gift_sales_exceptions where resolved_at is null and period_end >= $1 and period_start <= $2 order by first_seen desc, id desc limit 20`, [addDays(range.start, -7), range.end]);
  return giftSalesSection({
    range, lines, coveredDays: covered, firstSaleDay: new Map(first.map((f) => [f.order_name, f.d])), catalog,
    classification: rev ? { revision: rev.revision, catalog_version: rev.catalog_version, applied_on: rev.d } : null, settings,
    lastUpdate: last?.at ?? null, newestCollection: newest?.at ?? null,
    exceptions: exceptions.map((e) => ({ source: e.source, period: { start: e.s, end: e.e }, reason: e.reason, at: e.at })), now,
  });
}

/** Source status for the settings page: open exceptions, recent batches, settings. */
export async function giftSalesStatus() {
  const src = await one<any>("select status, last_success_at, last_failure_at, last_error from source_connections where id = $1", [GIFT_SALES_SOURCE_ID]);
  const batches = await query<any>(`select id, run_id, to_char(period_start,'YYYY-MM-DD') period_start, to_char(period_end,'YYYY-MM-DD') period_end, status, row_count,
      collected_at, received_at, problems from gift_sales_batches order by received_at desc limit 30`);
  const exceptions = await query<any>(`select id, source, stage, to_char(period_start,'YYYY-MM-DD') period_start, to_char(period_end,'YYYY-MM-DD') period_end, reason,
      first_seen, last_seen, occurrences from gift_sales_exceptions where resolved_at is null order by last_seen desc limit 50`);
  const days = await one<any>("select to_char(min(day),'YYYY-MM-DD') first, to_char(max(day),'YYYY-MM-DD') last, count(*)::int n from gift_sales_days");
  const classification = await one<any>("select revision, catalog_version, created_at from gift_sales_class_revisions order by catalog_version desc limit 1");
  return { source: src, days, batches, exceptions, classification, settings: await loadSettings(), ingestion_configured: (process.env.GIFT_SALES_INGEST_SECRET ?? "").length >= 32 };
}
