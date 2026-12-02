// Gift catalog storage: the catalog copy, field values, locks, audit history and classification versions.
//
// Versions: after each import of classifications or catalog details, and after every correction, the effective classification
// of each affected variant (variant override, else product default) is compared with its last recorded one. If any
// changed, a new version is added with the changed variants. Reports name the version they used; reading an older
// version gives exactly what it said then. Nothing recalculates a saved report: that is always an explicit request.
import type pg from "pg";
import { one, query, tx } from "../db";
import { createHash } from "node:crypto";
import { badRequest, notFound, HttpError } from "../http";
import { FIELDS, LIST_FIELDS, VARIANT_FIELDS, validValue, type FieldKey } from "../../shared/giftVocabulary";
import { decideProduct, effectiveFor, rowKey, type AiResult, type Existing, type FieldRow, type FieldState } from "./decide";
import type { NormalizedProduct } from "./catalog";

/** Operational facts entered by hand only (never by the classifier): verified fulfilment details. */
export const FULFILMENT_FIELDS = ["min_quantity", "processing_days", "personalization_lead_days", "shipping"] as const;
export type FulfilmentKey = (typeof FULFILMENT_FIELDS)[number];
export const ALL_EDITABLE = [...FIELDS, ...FULFILMENT_FIELDS] as const;
export type EditableKey = (typeof ALL_EDITABLE)[number];

export function validEditable(field: string, v: unknown, occasionIds: ReadonlySet<string>): boolean {
  if (v === null) return true;
  if (field === "min_quantity") return Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 100_000;
  if (field === "processing_days" || field === "personalization_lead_days") return Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 365;
  if (field === "shipping") return typeof v === "string" && v.trim().length >= 1 && v.length <= 200;
  return (FIELDS as readonly string[]).includes(field) && validValue(field as FieldKey, v, occasionIds);
}

export async function occasionList(db?: pg.PoolClient) {
  return query<{ id: string; name: string }>("select id, name from gift_occasions where active order by name", [], db);
}

// ------------------------------------------------------------------ catalog copy
/**
 * Saves the catalog as read. Returns products that are new or whose classified content changed. Products missing
 * from a complete read are marked removed (kept for history); an incomplete read removes nothing.
 */
export async function saveCatalog(products: NormalizedProduct[], complete: boolean) {
  const changed: string[] = [];
  const seen = new Set<string>();
  const metaChanged = new Set<string>();
  const touchedSkus = new Set<string>();
  for (const p of products) {
    seen.add(p.product_id);
    await tx(async (c) => {
      await lockProducts(c, [p.product_id]);
      const r = await saveProductIn(c, p);
      if (r.contentChanged) changed.push(p.product_id);
      if (r.metaChanged) metaChanged.add(p.product_id);
      for (const k of r.touchedSkus) touchedSkus.add(k);
    });
  }
  for (const x of await productsSharingSkus([...touchedSkus])) metaChanged.add(x);
  let removed = 0;
  if (complete) {
    const r = await query<{ product_id: string }>(`update gift_catalog_products set removed_at = now() where removed_at is null and not (product_id = any($1::text[])) returning product_id`, [[...seen]]);
    removed = r.length;
  }
  return { changed, removed, metaChanged: [...metaChanged] };
}

/** A SKU change or a new variant can make another product's SKU shared (or unique again): their matching details change too. */
export async function productsSharingSkus(skus: string[]) {
  if (!skus.length) return [];
  return (await query<{ product_id: string }>("select distinct product_id from gift_catalog_variants where sku = any($1::text[])", [skus])).map((r) => r.product_id);
}

/**
 * Saves one product's catalog details inside the caller's transaction (product lock already held, or a new product).
 * Any change to what is classified or matched bumps the product's revision, so answers prepared before it are refused.
 */
export async function saveProductIn(c: pg.PoolClient, p: NormalizedProduct) {
  const touchedSkus = new Set<string>();
  let metaChanged = false;
  const prev = await one<{ content_hash: string; title: string }>("select content_hash, title from gift_catalog_products where product_id = $1", [p.product_id], c);
  const prevVariants = new Map((await query<any>("select variant_id, sku, title, removed_at from gift_catalog_variants where product_id = $1", [p.product_id], c)).map((v) => [v.variant_id, v]));
  if (prev && prev.title !== p.title) metaChanged = true;
  for (const v of p.variants) {
    const old = prevVariants.get(v.variant_id);
    if (!old || old.removed_at || old.sku !== v.sku || old.title !== v.title) {
      metaChanged = true;
      if (old?.sku) touchedSkus.add(old.sku);
      if (v.sku) touchedSkus.add(v.sku);
    }
  }
  const current = new Set(p.variants.map((v) => v.variant_id));
  for (const [id, old] of prevVariants) if (!old.removed_at && !current.has(id)) metaChanged = true;
  const contentChanged = !prev || prev.content_hash !== p.content_hash;
  await query(`insert into gift_catalog_products (product_id, handle, title, product_type, tags, body_text, collections, options, image_url, content_hash)
               values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
               on conflict (product_id) do update set handle = excluded.handle, title = excluded.title, product_type = excluded.product_type,
                 tags = excluded.tags, body_text = excluded.body_text, collections = excluded.collections, options = excluded.options,
                 image_url = excluded.image_url, content_hash = excluded.content_hash, last_seen_at = now(), removed_at = null,
                 updated_at = case when gift_catalog_products.content_hash = excluded.content_hash then gift_catalog_products.updated_at else now() end`,
    [p.product_id, p.handle, p.title, p.product_type, p.tags, p.body_text, JSON.stringify(p.collections), JSON.stringify(p.options), p.image_url, p.content_hash], c);
  for (const v of p.variants) {
    await query(`insert into gift_catalog_variants (variant_id, product_id, title, sku, option_values, position) values ($1,$2,$3,$4,$5,$6)
                 on conflict (variant_id) do update set product_id = excluded.product_id, title = excluded.title, sku = excluded.sku,
                   option_values = excluded.option_values, position = excluded.position, last_seen_at = now(), removed_at = null`,
      [v.variant_id, p.product_id, v.title, v.sku, v.option_values, p.variant_positions.get(v.variant_id) ?? 1], c);
  }
  await query(`update gift_catalog_variants set removed_at = coalesce(removed_at, now()) where product_id = $1 and not (variant_id = any($2::text[]))`,
    [p.product_id, p.variants.map((v) => v.variant_id)], c);
  if (prev && (contentChanged || metaChanged)) await query("update gift_catalog_products set revision = revision + 1 where product_id = $1", [p.product_id], c);
  return { contentChanged, metaChanged: metaChanged || !prev, touchedSkus: [...touchedSkus] };
}

export async function loadProduct(productId: string, db?: pg.PoolClient) {
  const p = await one<any>("select * from gift_catalog_products where product_id = $1", [productId], db);
  if (!p) return null;
  const variants = await query<any>("select variant_id, title, sku, option_values, position, removed_at from gift_catalog_variants where product_id = $1 order by position, variant_id", [productId], db);
  return { ...p, variants: variants.filter((v) => !v.removed_at).map((v) => ({ variant_id: v.variant_id, title: v.title, sku: v.sku, option_values: v.option_values })), all_variants: variants };
}

/** Products waiting for classification: never classified, content changed since, or a re-run requested by the editor. */
export async function pendingProducts(limit: number) {
  return query<{ product_id: string }>(
    `select p.product_id from gift_catalog_products p
      where p.removed_at is null and not exists (
        select 1 from gift_class_runs r where r.product_id = p.product_id and r.outcome = 'classified' and r.content_hash = p.content_hash
           and r.ran_at > coalesce(p.rerun_requested_at, '-infinity'::timestamptz))
      order by p.first_seen_at, p.product_id limit $1`, [limit]);
}
export async function pendingCount() {
  return Number((await one<{ n: number }>(
    `select count(*)::int n from gift_catalog_products p where p.removed_at is null and not exists (
       select 1 from gift_class_runs r where r.product_id = p.product_id and r.outcome = 'classified' and r.content_hash = p.content_hash
          and r.ran_at > coalesce(p.rerun_requested_at, '-infinity'::timestamptz))`))?.n ?? 0);
}

async function existingFor(productId: string, db: pg.PoolClient): Promise<Existing> {
  const rows = await query<any>("select target_type, target_id, field, value, status, locked from gift_class_fields where product_id = $1", [productId], db);
  return new Map(rows.map((r) => [rowKey(r.target_type, r.target_id, r.field), { value: r.value, status: r.status, locked: r.locked }]));
}
// Key order is not meaningful (jsonb reorders keys), so values are compared in a canonical form.
const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon) : v && typeof v === "object"
  ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v ?? null;
const same = (a: unknown, b: unknown) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

// ------------------------------------------------------------------ automatic classification
/**
 * Row lock on the product: automatic updates, corrections and lock changes of one product run one at a time, and each
 * reads the field values (and locks) only after taking it. Several products are always locked in id order.
 */
export async function lockProducts(c: pg.PoolClient, productIds: string[]) {
  const ids = [...new Set(productIds)].sort();
  const got = await query<{ product_id: string }>("select product_id from gift_catalog_products where product_id = any($1::text[]) order by product_id for update", [ids], c);
  return new Set(got.map((g) => g.product_id));
}

export class StaleAnswerError extends Error {}

/**
 * Applies one classifier answer. Locked fields are untouched; earlier automatic values not produced now are removed.
 * The answer is refused (nothing written) if the product's content changed, or a re-run was requested, after the
 * classifier was given its details (`askedAt`).
 */
export async function applyAutomatic(productId: string, contentHash: string, ai: AiResult, classifierVersion: string, threshold: number | undefined, askedAt?: Date) {
  return tx(async (c) => {
    if (!(await lockProducts(c, [productId])).size) throw notFound("Product");
    const p = await loadProduct(productId, c);
    if (!p) throw notFound("Product");
    if (p.content_hash !== contentHash) throw new StaleAnswerError("The product changed while it was being classified; it will be classified again.");
    if (askedAt && p.rerun_requested_at && new Date(p.rerun_requested_at) > askedAt) throw new StaleAnswerError("A re-run was requested while the product was being classified.");
    return applyAnswerIn(c, p, ai, classifierVersion, threshold);
  });
}

/**
 * Applies one answer inside the caller's transaction (product lock held, details current). Locked fields are untouched;
 * earlier automatic values not produced now are removed. Records the run with the variants it covered and bumps the
 * product's revision, so an older answer arriving later is refused.
 */
export async function applyAnswerIn(c: pg.PoolClient, p: any, ai: AiResult, classifierVersion: string, threshold: number | undefined) {
    const productId: string = p.product_id;
    const existing = await existingFor(productId, c);
    const occasionIds = new Set((await occasionList(c)).map((o) => o.id));
    const rows = decideProduct(p, ai, existing, { threshold, occasionIds });
    const produced = new Set(rows.map((r) => rowKey(r.target_type, r.target_id, r.field)));
    let changes = 0;
    for (const r of rows) {
      const k = rowKey(r.target_type, r.target_id, r.field);
      const old = existing.get(k);
      if (old?.locked) continue;                           // a correction stays until the editor unlocks it; then a new run may replace it
      await upsertField(c, productId, r, classifierVersion, "classifier");
      if (!old || !same(old.value, r.value) || old.status !== r.status) {
        changes++;
        await query(`insert into gift_class_audit (actor, action, product_id, variant_id, field, old_value, new_value, old_status, new_status, note)
                     values ('classifier','auto',$1,$2,$3,$4,$5,$6,$7,$8)`,
          [productId, r.target_type === "variant" ? r.target_id : null, r.field, JSON.stringify(old?.value ?? null), JSON.stringify(r.value ?? null),
           old?.status ?? null, r.status, `${classifierVersion}: ${r.reason}`.slice(0, 500)], c);
      }
    }
    for (const [k, old] of existing) {
      if (produced.has(k) || old.locked || old.status === "manual") continue;
      const [t, id, field] = k.split(":");
      if ((FULFILMENT_FIELDS as readonly string[]).includes(field)) continue;
      await query("delete from gift_class_fields where target_type = $1 and target_id = $2 and field = $3", [t, id, field], c);
      changes++;
    }
    await query("insert into gift_class_runs (product_id, content_hash, classifier_version, outcome, variant_ids) values ($1,$2,$3,'classified',$4)",
      [productId, p.content_hash, classifierVersion, p.variants.map((v: any) => v.variant_id)], c);
    await query("update gift_catalog_products set revision = revision + 1 where product_id = $1", [productId], c);
    return { changes, needsReview: rows.filter((r) => r.status === "needs_review").length };
}


async function upsertField(c: pg.PoolClient, productId: string, r: FieldRow, classifierVersion: string | null, actor: string) {
  await query(`insert into gift_class_fields (target_type, target_id, product_id, field, value, status, locked, evidence, reason, confidence, classifier_version, updated_by)
               values ($1,$2,$3,$4,$5,$6,false,$7,$8,$9,$10,$11)
               on conflict (target_type, target_id, field) do update set value = excluded.value, status = excluded.status, locked = false,
                 evidence = excluded.evidence, reason = excluded.reason, confidence = excluded.confidence, classifier_version = excluded.classifier_version,
                 updated_at = now(), updated_by = excluded.updated_by`,
    [r.target_type, r.target_id, productId, r.field, JSON.stringify(r.value ?? null), r.status, JSON.stringify(r.evidence), r.reason, r.confidence, classifierVersion, actor], c);
}

// ------------------------------------------------------------------ corrections, locks, bulk
export type Correction = { target_type: "product" | "variant"; target_id: string; field: EditableKey; value: unknown; note?: string };

async function productOfTarget(t: "product" | "variant", id: string, db: pg.PoolClient) {
  if (t === "product") return (await one<{ product_id: string }>("select product_id from gift_catalog_products where product_id = $1", [id], db))?.product_id ?? null;
  return (await one<{ product_id: string }>("select product_id from gift_catalog_variants where variant_id = $1", [id], db))?.product_id ?? null;
}

function checkCorrection(x: Correction, occasionIds: ReadonlySet<string>) {
  if (x.target_type !== "product" && x.target_type !== "variant") throw badRequest("target_type must be product or variant.");
  if (!/^[0-9]{1,20}$/.test(String(x.target_id))) throw badRequest("target_id must be a store id.");
  if (!(ALL_EDITABLE as readonly string[]).includes(x.field)) throw badRequest(`Unknown field ${String(x.field).slice(0, 40)}.`);
  if (x.target_type === "variant" && !(VARIANT_FIELDS as readonly string[]).includes(x.field) && !(FULFILMENT_FIELDS as readonly string[]).includes(x.field))
    throw badRequest(`${x.field} is set on the product, not per variant.`);
  let v = x.value;
  if (LIST_FIELDS.includes(x.field as FieldKey) && Array.isArray(v)) v = [...new Set(v.map(String))].sort();
  if (!validEditable(x.field, v, occasionIds)) throw badRequest(`That value is not allowed for ${x.field}.`);
  return v;
}

/** Editor corrections: each becomes a manual, locked value (with audit). One new version for the whole set. */
export async function correct(items: Correction[], actor: string, action: "correct" | "bulk") {
  if (!items.length || items.length > 2000) throw badRequest("Send 1 to 2,000 changes.");
  const products = await tx((c) => writeCorrections(c, items, actor, action));
  const version = await commitVersion([...products], actor, action === "bulk" ? "Bulk correction" : "Correction");
  return { products: products.size, version };
}

/** Writes corrections inside the caller's transaction (taking the product locks, if not already held). */
async function writeCorrections(c: pg.PoolClient, items: Correction[], actor: string, action: "correct" | "bulk") {
  const products = new Set<string>();
  {
    const occasionIds = new Set((await occasionList(c)).map((o) => o.id));
    const resolved: [Correction, unknown, string][] = [];
    for (const x of items) {
      const value = checkCorrection(x, occasionIds);
      const productId = await productOfTarget(x.target_type, x.target_id, c);
      if (!productId) throw notFound(x.target_type === "product" ? "Product" : "Variant");
      resolved.push([x, value, productId]);
      products.add(productId);
    }
    await lockProducts(c, [...products]);
    for (const [x, value, productId] of resolved) {
      const old = await one<any>("select value, status from gift_class_fields where target_type = $1 and target_id = $2 and field = $3", [x.target_type, x.target_id, x.field], c);
      await query(`insert into gift_class_fields (target_type, target_id, product_id, field, value, status, locked, evidence, reason, confidence, classifier_version, updated_by)
                   values ($1,$2,$3,$4,$5,'manual',true,'[]',$6,null,null,$7)
                   on conflict (target_type, target_id, field) do update set value = excluded.value, status = 'manual', locked = true, evidence = '[]',
                     reason = excluded.reason, confidence = null, classifier_version = null, updated_at = now(), updated_by = excluded.updated_by`,
        [x.target_type, x.target_id, productId, x.field, JSON.stringify(value ?? null), (x.note ? String(x.note) : "Corrected by the catalog editor.").slice(0, 300), actor], c);
      await query(`insert into gift_class_audit (actor, action, product_id, variant_id, field, old_value, new_value, old_status, new_status, note)
                   values ($1,$2,$3,$4,$5,$6,$7,$8,'manual',$9)`,
        [actor, action, productId, x.target_type === "variant" ? x.target_id : null, x.field, JSON.stringify(old?.value ?? null), JSON.stringify(value ?? null), old?.status ?? null,
         x.note ? String(x.note).slice(0, 300) : null], c);
    }
  }
  return products;
}

// ------------------------------------------------------------------ bulk edit
export type BulkRequest = { product_ids?: unknown; field?: unknown; mode?: unknown; value?: unknown; token?: unknown; note?: unknown };

function checkBulk(b: BulkRequest) {
  const ids: string[] = Array.isArray(b?.product_ids) ? [...new Set<string>(b.product_ids.filter((x): x is string => typeof x === "string" && /^[0-9]{1,20}$/.test(x)))] : [];
  if (!ids.length || ids.length > 500) throw badRequest("Choose 1 to 500 products.");
  if (!(ALL_EDITABLE as readonly string[]).includes(b?.field as string)) throw badRequest("Choose a field.");
  const field = b.field as EditableKey;
  const mode = b?.mode === "add" || b?.mode === "remove" ? b.mode : "set";
  if (mode !== "set" && !LIST_FIELDS.includes(field as FieldKey)) throw badRequest("Add and remove apply to occasions and recipients only.");
  return { ids, field, mode: mode as "set" | "add" | "remove" };
}

/**
 * Bulk edit plan: every product's current value, status and lock, the value it would get, and a token over all of it.
 * Apply needs the preview's token, so any change made in between (a run, another tab) is refused, not overwritten.
 */
export async function bulkPlan(b: BulkRequest, db?: pg.PoolClient) {
  const { ids, field, mode } = checkBulk(b);
  const rows = await query<any>(
    `select p.product_id, p.title, f.value, f.status, coalesce(f.locked, false) locked from gift_catalog_products p
       left join gift_class_fields f on f.target_type = 'product' and f.target_id = p.product_id and f.field = $2
      where p.product_id = any($1::text[]) and p.removed_at is null order by lower(p.title), p.product_id`, [ids, field], db);
  if (rows.length !== ids.length) throw badRequest("Some products were not found.");
  const plan = rows.map((x) => {
    let next: unknown = b.value ?? null;
    if (mode !== "set") {
      const cur = new Set<string>(Array.isArray(x.value) ? x.value : []);
      for (const v of Array.isArray(b.value) ? b.value : [b.value]) mode === "add" ? cur.add(String(v)) : cur.delete(String(v));
      next = [...cur].sort();
    }
    return { product_id: x.product_id as string, title: x.title as string, current: x.value, status: (x.status ?? "unspecified") as string, locked: x.locked as boolean, next,
      changes: !same(x.value, next) || x.status !== "manual" };
  });
  const token = createHash("sha256").update(JSON.stringify([field, mode, canon(b.value ?? null), plan.map((x) => [x.product_id, canon(x.current), x.status, x.locked])])).digest("hex").slice(0, 24);
  return { field, mode, plan, token };
}

type BulkHook = () => Promise<void>;
let afterInitialRead: BulkHook | null = null;
/** Tests only: runs after Bulk Apply's first (unlocked) read and before it takes the product locks. */
export function _setBulkApplyHookForTests(h: BulkHook | null) { afterInitialRead = h; }

/**
 * Bulk Apply in one transaction: take the product locks, re-read the fields under them, check the preview token
 * against that fresh read, then write. A correction or automatic update that committed after the preview (or after
 * this request's own first read) changes the token: 409 stale_preview, nothing written.
 */
export async function bulkApply(b: BulkRequest, actor: string) {
  const products = await tx(async (c) => {
    const first = await bulkPlan(b, c);                                // validates the request and the products (no locks yet)
    if (afterInitialRead) await afterInitialRead();
    await lockProducts(c, first.plan.map((x) => x.product_id));
    const plan = await bulkPlan(b, c);                                 // re-read under the locks: this is what gets applied
    if (b?.token !== plan.token) throw new HttpError(409, "stale_preview", "These products changed since the preview. Preview again before applying.");
    const note = typeof b.note === "string" ? b.note : "Bulk edit";
    const items = plan.plan.filter((x) => x.changes).map((x) => ({ target_type: "product" as const, target_id: x.product_id, field: plan.field, value: x.next, note }));
    return items.length ? writeCorrections(c, items, actor, "bulk") : new Set<string>();
  });
  const version = products.size ? await commitVersion([...products], actor, "Bulk correction") : null;
  return { products: products.size, version };
}

/** Lock keeps the current value as a manual one; unlock lets the next automatic run replace it. */
export async function setLock(t: "product" | "variant", id: string, field: string, lock: boolean, actor: string) {
  return tx(async (c) => {
    const pid = await productOfTarget(t, id, c);
    if (!pid) throw notFound(t === "product" ? "Product" : "Variant");
    await lockProducts(c, [pid]);
    const row = await one<any>("select product_id, value, status, locked from gift_class_fields where target_type = $1 and target_id = $2 and field = $3", [t, id, field], c);
    if (!row) throw notFound("Field value");
    if (row.locked === lock) return { changed: false };
    await query(`update gift_class_fields set locked = $4, status = 'manual', updated_at = now(), updated_by = $5 where target_type = $1 and target_id = $2 and field = $3`, [t, id, field, lock, actor], c);
    await query(`insert into gift_class_audit (actor, action, product_id, variant_id, field, old_value, new_value, old_status, new_status)
                 values ($1,$2,$3,$4,$5,$6,$6,$7,'manual')`, [actor, lock ? "lock" : "unlock", row.product_id, t === "variant" ? id : null, field, JSON.stringify(row.value), row.status], c);
    // Unlocking asks for a fresh automatic run of that product (its other fields are unaffected).
    if (!lock) await query("update gift_catalog_products set rerun_requested_at = now(), revision = revision + 1 where product_id = $1", [row.product_id], c);
    return { changed: true, product_id: row.product_id };
  });
}

/** Asks the next weekly run to classify these products again. Locked values stay. */
export async function requestRerun(productIds: string[] | "all", actor: string) {
  const rows = productIds === "all"
    ? await query<{ product_id: string }>("update gift_catalog_products set rerun_requested_at = now(), revision = revision + 1 where removed_at is null returning product_id")
    : await query<{ product_id: string }>("update gift_catalog_products set rerun_requested_at = now(), revision = revision + 1 where product_id = any($1::text[]) and removed_at is null returning product_id", [productIds]);
  await query(`insert into gift_class_audit (actor, action, product_id, note) select $1, 'rerun', unnest($2::text[]), 'Re-run requested'`, [actor, rows.map((r) => r.product_id)]);
  return { requested: rows.length };
}

// ------------------------------------------------------------------ effective classification and versions
export async function effectiveOfProduct(productId: string, db?: pg.PoolClient) {
  const rows = await query<any>("select target_type, target_id, field, value, status, locked from gift_class_fields where product_id = $1", [productId], db);
  const prod = new Map<string, FieldState>(), byVariant = new Map<string, Map<string, FieldState>>();
  for (const r of rows) {
    const st = { value: r.value, status: r.status, locked: r.locked };
    if (r.target_type === "product") prod.set(r.field, st);
    else { if (!byVariant.has(r.target_id)) byVariant.set(r.target_id, new Map()); byVariant.get(r.target_id)!.set(r.field, st); }
  }
  const variants = await query<{ variant_id: string }>("select variant_id from gift_catalog_variants where product_id = $1 and removed_at is null", [productId], db);
  return variants.map((v) => {
    const vr = byVariant.get(v.variant_id) ?? new Map();
    const e = effectiveFor(prod, vr);
    const fulfilment: Record<string, unknown> = {};
    for (const f of FULFILMENT_FIELDS) { const x = vr.get(f) ?? prod.get(f); fulfilment[f] = x && x.status === "manual" ? x.value : null; }
    return { variant_id: v.variant_id, effective: { ...e.fields, ...fulfilment, needs_review: Object.values(e.status).includes("needs_review") } };
  });
}

/** Adds a version if any variant of these products now resolves differently from its last recorded version. */
export async function commitVersion(productIds: string[], actor: string, reason: string) {
  if (!productIds.length) return null;
  return tx(async (c) => {
    await c.query("lock table gift_class_versions in exclusive mode");
    const changed: { variant_id: string; product_id: string; effective: unknown; match: unknown }[] = [];
    for (const pid of [...new Set(productIds)]) {
      const meta = new Map((await query<any>(
        `select v.variant_id, v.sku, v.title variant_title, p.title product_title,
                (v.sku is not null and (select count(*) from gift_catalog_variants x where x.sku = v.sku) = 1) sku_unique
           from gift_catalog_variants v join gift_catalog_products p on p.product_id = v.product_id where v.product_id = $1`, [pid], c)).map((m) => [m.variant_id, m]));
      for (const v of await effectiveOfProduct(pid, c)) {
        const m = meta.get(v.variant_id);
        // Matching details are frozen with the version, so a later SKU or title change never alters how an old version matched.
        const match = { sku: m?.sku ?? null, sku_unique: !!m?.sku_unique, product_title: m?.product_title ?? null, variant_title: m?.variant_title ?? null };
        const last = await one<{ effective: unknown; match: unknown }>("select effective, match from gift_class_variant_history where variant_id = $1 order by version desc limit 1", [v.variant_id], c);
        if (!last || !same(last.effective, v.effective) || !same(last.match, match)) changed.push({ variant_id: v.variant_id, product_id: pid, effective: v.effective, match });
      }
    }
    if (!changed.length) return null;
    const next = Number((await one<{ v: number }>("select coalesce(max(version), 0) + 1 v from gift_class_versions", [], c))!.v);
    await query("insert into gift_class_versions (version, actor, reason, changed_variants) values ($1,$2,$3,$4)", [next, actor, reason, changed.length], c);
    for (const x of changed) await query("insert into gift_class_variant_history (variant_id, version, product_id, effective, match) values ($1,$2,$3,$4,$5)",
      [x.variant_id, next, x.product_id, JSON.stringify(x.effective), JSON.stringify(x.match)], c);
    return next;
  });
}

export async function currentVersion() {
  return Number((await one<{ v: number }>("select coalesce(max(version), 0) v from gift_class_versions"))?.v ?? 0);
}
