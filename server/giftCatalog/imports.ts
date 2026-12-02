// Import endpoints for the weekly classification run (outside the dashboard). Its own credential only, no session.
//
// GET  /api/gift-catalog/import/status
//      → every known product: its revision token, the variants its last classification covered, and, when it needs
//        classifying, why (not classified yet, variants added since its last classification, or a re-run the editor
//        requested). Products not listed are new; store variants missing from classified_variant_ids also need one.
// POST /api/gift-catalog/import   { run, items: [{ product, collections, revision, answer? }] }   (at most 100 items)
//      `revision` is the token the status gave for that product ("new" for a product the status did not list). Under the
//      product lock the server checks it is still current; an outdated item is refused whole (no details saved, no
//      answer applied, pending re-run requests kept), so a delayed import can never overwrite newer results.
//      `product` is the store's own product JSON; `collections` the product's collections; `answer` the
//      classification (per field: value, evidence quotes, confidence, note). Items without an answer only refresh catalog
//      details (titles, SKUs, variants), so reports keep matching correctly. Every answer goes through the same decision
//      engine as before: vocabulary, evidence found in the product's own text, confidence, conflicts, locks.
// The dashboard never calls an AI model and holds no prompt or rules: those stay with the weekly run.
import { z } from "zod";
import { one, query, tx } from "../db";
import { HttpError, json, readJson } from "../http";
import { hit } from "../rateLimit";
import { redact, logServerError } from "../redact";
import { importAuthorized } from "./config";
import { normalizeProduct } from "./catalog";
import { saveProductIn, applyAnswerIn, loadProduct, commitVersion, productsSharingSkus } from "./store";

const id = z.union([z.number().int().nonnegative(), z.string().regex(/^[0-9]{1,20}$/)]);
const field = z.object({ value: z.unknown(), evidence: z.array(z.string().max(500)).max(20).optional(), confidence: z.number().min(0).max(1).optional(),
  note: z.string().max(500).optional() });
const fields = z.record(z.string(), field);
const itemSchema = z.object({
  product: z.object({
    id, handle: z.string().min(1).max(300), title: z.string().min(1).max(500), product_type: z.string().max(200).nullable().optional(),
    tags: z.union([z.array(z.string().max(2000)).max(250), z.string().max(50_000)]).optional(), body_html: z.string().max(200_000).nullable().optional(),
    options: z.array(z.object({ name: z.string().max(200), values: z.array(z.string().max(300)).max(250).optional() })).max(10).optional(),
    images: z.array(z.object({ src: z.string().max(1000) })).max(50).optional(),
    variants: z.array(z.object({ id, title: z.string().max(500), sku: z.string().max(200).nullable().optional(), option1: z.string().max(300).nullable().optional(),
      option2: z.string().max(300).nullable().optional(), option3: z.string().max(300).nullable().optional(), position: z.number().int().optional() })).min(1).max(250),
  }),
  collections: z.array(z.object({ id, handle: z.string().max(300), title: z.string().max(300) })).max(500).default([]),
  revision: z.string().regex(/^(new|r[0-9]{1,15})$/),
  answer: z.object({ product: fields, variants: z.array(z.object({ variant_id: id, fields })).max(250).optional() }).optional(),
});
const bodySchema = z.object({ run: z.string().trim().min(3).max(80).regex(/^[A-Za-z0-9._:-]+$/), items: z.array(z.unknown()).min(1).max(100) });

export async function handleGiftImport(req: Request, path: string) {
  if (!importAuthorized(req)) throw new HttpError(401, "unauthorized", "A valid import credential is required.");
  await hit({ bucket: "giftimport", limit: 600, windowSec: 3600 });
  if (path === "/gift-catalog/import/status" && req.method === "GET") return json(await importStatus());
  if (path === "/gift-catalog/import" && req.method === "POST") return json(await importBatch(await readJson(req, 8_000_000)));
  throw new HttpError(404, "not_found", "No such endpoint.");
}

export async function importStatus() {
  const rows = await query<any>(
    `select p.product_id, p.revision, p.content_hash, p.rerun_requested_at, r.ran_at, r.content_hash classified_hash, r.variant_ids classified_variants,
            coalesce((select array_agg(v.variant_id order by v.variant_id) from gift_catalog_variants v where v.product_id = p.product_id and v.removed_at is null), '{}') variant_ids
       from gift_catalog_products p
       left join lateral (select ran_at, content_hash, variant_ids from gift_class_runs x where x.product_id = p.product_id and x.outcome = 'classified'
                           order by ran_at desc, id desc limit 1) r on true
      where p.removed_at is null order by p.product_id`);
  return { ok: true, schema_version: 2, products: rows.map((r) => {
    const covered = new Set<string>(r.classified_variants ?? []);
    const needs = !r.ran_at ? "not_classified"
      : r.rerun_requested_at && new Date(r.rerun_requested_at) > new Date(r.ran_at) ? "rerun_requested"
      : (r.variant_ids as string[]).some((v) => !covered.has(v)) ? "new_variants" : null;
    // classified_variant_ids lets the run also queue variants the store has but the dashboard has not seen yet.
    return { product_id: r.product_id, revision: `r${r.revision}`, needs, classified: !!r.ran_at, classified_variant_ids: [...covered].sort(),
      content_changed_since_classified: !!r.ran_at && r.classified_hash !== r.content_hash };
  }) };
}

export class OutdatedItemError extends Error {}

/** One item in one transaction: lock, check the revision token, then save details and apply the answer together. */
async function importItem(p: ReturnType<typeof normalizeProduct>, token: string, answer: any, run: string) {
  return tx(async (c) => {
    // Serializes everything touching this product, including a product that does not exist yet.
    await c.query("select pg_advisory_xact_lock(hashtext('gift-product:' || $1))", [p.product_id]);
    const row = await one<{ revision: string }>("select revision from gift_catalog_products where product_id = $1 for update", [p.product_id], c);
    const current = row ? `r${row.revision}` : "new";
    if (token !== current) throw new OutdatedItemError(row ? "Outdated: the product changed, was classified again or a re-run was requested after this run read it."
      : "Outdated: the product is not known to the dashboard; prepare again.");
    const saved = await saveProductIn(c, p);
    if (answer) {
      const loaded = await loadProduct(p.product_id, c);
      await applyAnswerIn(c, loaded, answer, run, undefined);
    }
    return saved;
  });
}

export async function importBatch(body: unknown) {
  const b = bodySchema.safeParse(body);
  if (!b.success) throw new HttpError(422, "invalid_request", "Send { run, items } with 1 to 100 items.");
  const run = b.data.run;
  const results: { index: number; product_id: string | null; outcome: "classified" | "details_saved" | "rejected"; error?: string }[] = [];
  const touched = new Set<string>();
  const skus = new Set<string>();
  for (const [index, raw] of b.data.items.entries()) {
    const it = itemSchema.safeParse(raw);
    if (!it.success) {
      const rid = (raw as any)?.product?.id;
      const where = it.error.issues[0]?.path.join(".") ?? "";
      results.push({ index, product_id: /^[0-9]{1,20}$/.test(String(rid ?? "")) ? String(rid) : null, outcome: "rejected",
        error: `Item does not match the import format${where ? ` (${where.slice(0, 80)})` : ""}.` });
      continue;
    }
    const { product, collections, answer, revision } = it.data;
    const p = normalizeProduct(product as any, collections.map((c) => ({ id: String(c.id), handle: c.handle, title: c.title })));
    const pid = p.product_id;
    try {
      const ai = answer ? { product: answer.product, variants: (answer.variants ?? []).map((v) => ({ variant_id: String(v.variant_id), fields: v.fields })) } : null;
      const saved = await importItem(p, revision, ai, run);
      touched.add(pid);
      if (saved.metaChanged) for (const x of saved.touchedSkus) skus.add(x);
      results.push({ index, product_id: pid, outcome: answer ? "classified" : "details_saved" });
    } catch (e) {
      const msg = e instanceof OutdatedItemError || e instanceof HttpError ? e.message : "Could not be imported.";
      if (!(e instanceof OutdatedItemError) && !(e instanceof HttpError)) logServerError("gift-import", e);
      results.push({ index, product_id: pid, outcome: "rejected", error: redact(msg, 200) });
    }
  }
  for (const x of await productsSharingSkus([...skus])) touched.add(x);
  const version = await commitVersion([...touched], "import", `Weekly classification import (${run})`);
  const count = (o: string) => results.filter((r) => r.outcome === o).length;
  await one(`insert into gift_catalog_imports (run, items, classified, details_saved, rejected, version) values ($1,$2,$3,$4,$5,$6) returning id`,
    [run, results.length, count("classified"), count("details_saved"), count("rejected"), version]);
  return { ok: true, run, version, classified: count("classified"), details_saved: count("details_saved"), rejected: count("rejected"), results };
}
