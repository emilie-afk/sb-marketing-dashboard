// Gift Catalog (Marketing Planning): search and review the automatic gift classification, correct and lock fields,
// bulk edit with a preview, explicit re-runs, refresh, versions and the private classifier configuration.
// Reading: every team member. Changing anything: only the catalog editor email(s); dashboard roles grant nothing.
import type { Router } from "../router";
import { query, one } from "../db";
import { badRequest, notFound, readJson } from "../http";
import { FIELDS, REVENUE_GROUPS, PRODUCT_FORMATS, VOCAB_VERSION, vocabularyExport } from "../../shared/giftVocabulary";
import { assertCatalogEditor, isCatalogEditor, activeConfig, uploadConfig, classifierKeyConfigured } from "../giftCatalog/config";
import { correct, setLock, bulkPlan, bulkApply, requestRerun, currentVersion, occasionList, effectiveOfProduct, pendingCount, ALL_EDITABLE, FULFILMENT_FIELDS, type Correction } from "../giftCatalog/store";
import { storeOrigin } from "../giftCatalog/storefront";
import { enqueuePull } from "../syncJobs";

const PAGE = 50;
const isId = (s: unknown) => typeof s === "string" && /^[0-9]{1,20}$/.test(s);
const productLink = (handle: string) => { const o = storeOrigin(); return o ? `${o}/products/${encodeURIComponent(handle)}` : null; };

// Product-level value of a field, as reporting sees it: applied (auto/manual) values only.
const applied = (f: string) => `(select case when x.status in ('auto','manual') then x.value end from gift_class_fields x where x.target_type = 'product' and x.target_id = p.product_id and x.field = '${f}')`;

export function registerGiftCatalog(r: Router) {
  r.get("/gift-catalog", async ({ url, session }) => {
    const s = url.searchParams;
    const where: string[] = ["p.removed_at is null"];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace("$?", `$${params.length}`)); };
    const qtext = (s.get("q") ?? "").trim().slice(0, 100);
    if (qtext) { params.push(qtext); where.push(`(p.title ilike '%' || $${params.length} || '%' or p.product_id = $${params.length})`); }
    const queue = s.get("queue");
    if (queue === "needs_review") where.push("exists (select 1 from gift_class_fields f where f.product_id = p.product_id and f.status = 'needs_review')");
    else if (queue === "conflict") where.push("exists (select 1 from gift_class_fields f where f.product_id = p.product_id and f.status = 'needs_review' and f.reason like 'Conflict:%')");
    else if (queue === "unclassified") where.push(`coalesce(${applied("revenue_group")} #>> '{}', 'unclassified') = 'unclassified'`);
    else if (queue === "pending") where.push(`not exists (select 1 from gift_class_runs r where r.product_id = p.product_id and r.outcome = 'classified' and r.content_hash = p.content_hash
                                               and r.ran_at > coalesce(p.rerun_requested_at, '-infinity'::timestamptz))`);
    else if (queue === "locked") where.push("exists (select 1 from gift_class_fields f where f.product_id = p.product_id and f.locked)");
    const rg = s.get("revenue_group");
    if (rg && rg in REVENUE_GROUPS) add(`coalesce(${applied("revenue_group")} #>> '{}', 'unclassified') = $?`, rg);
    const fmt = s.get("format");
    if (fmt && fmt in PRODUCT_FORMATS) add(`${applied("product_format")} #>> '{}' = $?`, fmt);
    const occ = s.get("occasion");
    if (occ && /^[a-z0-9-]{2,60}$/.test(occ)) add(`coalesce(${applied("occasions")}, '[]') ? $?`, occ);
    const rec = s.get("recipient");
    if (rec && /^[a-z_]{2,40}$/.test(rec)) add(`coalesce(${applied("recipients")}, '[]') ? $?`, rec);
    const pers = s.get("personalization");
    if (pers && /^[a-z_]{2,40}$/.test(pers)) add(`${applied("personalization")} #>> '{}' = $?`, pers);
    const plant = s.get("plant");
    if (plant && ["yes", "no", "unknown"].includes(plant)) add(`${applied("plant_included")} #>> '{}' = $?`, plant);
    const page = Math.max(0, Math.min(1000, Number(s.get("page") ?? 0) | 0));
    const w = where.join(" and ");
    const total = Number((await one<{ n: number }>(`select count(*)::int n from gift_catalog_products p where ${w}`, params))!.n);
    const rows = await query<any>(
      `select p.product_id, p.handle, p.title, p.image_url, p.updated_at,
              (select count(*)::int from gift_catalog_variants v where v.product_id = p.product_id and v.removed_at is null) variants,
              (select coalesce(jsonb_object_agg(f.field, jsonb_build_object('value', f.value, 'status', f.status, 'locked', f.locked)), '{}')
                 from gift_class_fields f where f.target_type = 'product' and f.target_id = p.product_id) fields,
              (select count(*)::int from gift_class_fields f where f.product_id = p.product_id and f.status = 'needs_review') review_count,
              (select max(r.ran_at) from gift_class_runs r where r.product_id = p.product_id and r.outcome = 'classified') classified_at
         from gift_catalog_products p where ${w} order by lower(p.title), p.product_id limit ${PAGE} offset ${page * PAGE}`, params);
    const counts = await one<any>(`select
        (select count(*)::int from gift_catalog_products where removed_at is null) products,
        (select count(distinct product_id)::int from gift_class_fields where status = 'needs_review') needs_review,
        (select count(distinct product_id)::int from gift_class_fields where status = 'needs_review' and reason like 'Conflict:%') conflict`);
    const refresh = await one<any>("select started_at, finished_at, outcome, products_seen, classified, classify_failed, pending, error from gift_catalog_refreshes order by started_at desc limit 1");
    const cfg = await activeConfig();
    return {
      items: rows.map((x) => ({ ...x, link: productLink(x.handle) })), total, page, pageSize: PAGE,
      counts: { ...counts, pending: await pendingCount() },
      lastRefresh: refresh, version: await currentVersion(), vocabVersion: VOCAB_VERSION,
      classifier: { configVersion: cfg?.version ?? null, keyConfigured: classifierKeyConfigured() },
      vocabulary: { ...vocabularyExport(), occasions: await occasionList() },
      canEdit: isCatalogEditor(session),
    };
  });

  r.get("/gift-catalog/products/:id", async ({ params, session }) => {
    if (!isId(params.id)) throw notFound("Product");
    const p = await one<any>("select product_id, handle, title, product_type, tags, collections, options, image_url, content_hash, first_seen_at, last_seen_at, removed_at, updated_at from gift_catalog_products where product_id = $1", [params.id]);
    if (!p) throw notFound("Product");
    const variants = await query<any>("select variant_id, title, sku, option_values, position, removed_at from gift_catalog_variants where product_id = $1 order by position, variant_id", [params.id]);
    const dupSkus = new Set((await query<{ sku: string }>(
      "select sku from gift_catalog_variants where sku = any($1::text[]) group by sku having count(*) > 1", [variants.map((v) => v.sku).filter(Boolean)])).map((x) => x.sku));
    const fields = await query<any>("select target_type, target_id, field, value, status, locked, evidence, reason, confidence, classifier_version, updated_at, updated_by from gift_class_fields where product_id = $1", [params.id]);
    const audit = await query<any>("select at, actor, action, variant_id, field, old_value, new_value, old_status, new_status, note from gift_class_audit where product_id = $1 order by at desc, id desc limit 200", [params.id]);
    const runs = await query<any>("select ran_at, classifier_version, outcome, error from gift_class_runs where product_id = $1 order by ran_at desc limit 10", [params.id]);
    return { product: { ...p, link: productLink(p.handle) }, variants: variants.map((v) => ({ ...v, sku_duplicate: !!v.sku && dupSkus.has(v.sku) })),
      fields, effective: await effectiveOfProduct(params.id), audit, runs, version: await currentVersion(), canEdit: isCatalogEditor(session) };
  });

  r.post("/gift-catalog/corrections", async ({ req, session }) => {
    assertCatalogEditor(session);
    const b = await readJson(req);
    const items: Correction[] = Array.isArray(b?.items) ? b.items : [];
    if (!items.length || items.length > 200) throw badRequest("Send 1 to 200 corrections.");
    return correct(items, session.email, "correct");
  }, "viewer");

  r.post("/gift-catalog/lock", async ({ req, session }) => {
    assertCatalogEditor(session);
    const b = await readJson(req);
    if (!["product", "variant"].includes(b?.target_type) || !isId(b?.target_id) || !(ALL_EDITABLE as readonly string[]).includes(b?.field) || typeof b?.locked !== "boolean")
      throw badRequest("Send target_type, target_id, field and locked.");
    return setLock(b.target_type, b.target_id, b.field, b.locked, session.email);
  }, "viewer");

  // Bulk edit: preview returns a token over the current values; apply locks the products, re-reads them and refuses a
  // stale token (409 stale_preview) in the same transaction as the writes (server/giftCatalog/store.ts).
  r.post("/gift-catalog/bulk/preview", async ({ req, session }) => {
    assertCatalogEditor(session);
    return bulkPlan(await readJson(req));
  }, "viewer");
  r.post("/gift-catalog/bulk/apply", async ({ req, session }) => {
    assertCatalogEditor(session);
    return bulkApply(await readJson(req), session.email);
  }, "viewer");

  r.post("/gift-catalog/rerun", async ({ req, session }) => {
    assertCatalogEditor(session);
    const b = await readJson(req);
    if (b?.all === true) return requestRerun("all", session.email);
    const ids = Array.isArray(b?.product_ids) ? b.product_ids.filter(isId).slice(0, 500) : [];
    if (!ids.length) throw badRequest("Choose products, or all.");
    return requestRerun(ids, session.email);
  }, "viewer");

  r.post("/gift-catalog/refresh", async ({ session }) => {
    assertCatalogEditor(session);
    return enqueuePull("gift_catalog", "manual", session.email);
  }, "viewer");

  // Private configuration: write-only. The response (and every read) shows the version only.
  r.post("/gift-catalog/classifier-config", async ({ req, session }) => {
    assertCatalogEditor(session);
    return uploadConfig(await readJson(req, 300_000), session.email);
  }, "viewer");

  r.get("/gift-catalog/versions", async () => ({
    current: await currentVersion(),
    versions: await query("select version, created_at, actor, reason, changed_variants from gift_class_versions order by version desc limit 100"),
    fields: [...FIELDS, ...FULFILMENT_FIELDS],
  }));
}
