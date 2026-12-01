// The gift catalog pull (hourly, and "Refresh now"): reads the store's public catalog, then classifies new and changed
// products automatically until the time budget runs out. The initial backfill continues over the following runs.
// Classification needs both GIFT_CLASSIFIER_API_KEY and an active private configuration; without them the catalog is
// still refreshed and products wait as "not yet classified" (revenue Unclassified, never guessed).
import { one, query } from "../db";
import { redact } from "../redact";
import { readProducts, readCollections, readCollectionMembers, normalizeProduct, storeOrigin } from "./storefront";
import { activeConfig, classifierKeyConfigured } from "./config";
import { classify } from "./classifier";
import { saveCatalog, pendingProducts, pendingCount, loadProduct, applyAutomatic, recordFailedRun, commitVersion, occasionList } from "./store";

export const GIFT_SOURCE_ID = "pull.gift_catalog";
export const giftCatalogConfigured = () => !!storeOrigin();
export const JOB_BUDGET = { totalMs: 13 * 60_000, readMs: 6 * 60_000, batch: 24, concurrency: 4 };

export async function runGiftCatalog(actor: string, opts: { now?: () => number; budget?: Partial<typeof JOB_BUDGET>; skipRead?: boolean } = {}) {
  const now = opts.now ?? Date.now;
  const b = { ...JOB_BUDGET, ...opts.budget };
  const start = now();
  const refresh = await one<{ id: string }>("insert into gift_catalog_refreshes default values returning id");
  const problems: string[] = [];
  let seen = 0, changed = 0, removed = 0, collectionsRead = 0;

  let membershipReady = true;
  if (!opts.skipRead) {
    try {
      const readDeadline = start + b.readMs;
      const prods = await readProducts(readDeadline);
      const cols = await readCollections(readDeadline);
      if (cols.complete) {
        for (const c of cols.items) await query(`insert into gift_catalog_collections (collection_id, handle, title) values ($1,$2,$3)
            on conflict (collection_id) do update set handle = excluded.handle, title = excluded.title, removed_at = null`, [String(c.id), c.handle, c.title]);
        await query("update gift_catalog_collections set removed_at = coalesce(removed_at, now()) where not (collection_id = any($1::text[]))", [cols.items.map((c) => String(c.id))]);
      } else problems.push("The store's collection list could not be read completely");
      // Membership: oldest first, as many as the time allows; the rest continue next run.
      const due = await query<{ collection_id: string; handle: string }>("select collection_id, handle from gift_catalog_collections where removed_at is null order by read_at nulls first, collection_id");
      for (const c of due) {
        if (now() > readDeadline) break;
        const m = await readCollectionMembers(c.handle, readDeadline);
        if (!m.complete) break;
        await query("update gift_catalog_collections set product_ids = $2, read_at = now() where collection_id = $1", [c.collection_id, m.items.map((x) => String(x.id))]);
        collectionsRead++;
      }
      const unread = Number((await one<{ n: number }>("select count(*)::int n from gift_catalog_collections where removed_at is null and read_at is null"))!.n);
      membershipReady = unread === 0 && cols.complete;
      if (unread) problems.push(`Collection membership is still being read (${unread} collection(s) left); classification starts once every collection has been read`);
      if (prods.complete) {
        const members = new Map<string, { id: string; handle: string; title: string }[]>();
        for (const c of await query<any>("select collection_id, handle, title, product_ids from gift_catalog_collections where removed_at is null and read_at is not null"))
          for (const pid of c.product_ids as string[]) { if (!members.has(pid)) members.set(pid, []); members.get(pid)!.push({ id: c.collection_id, handle: c.handle, title: c.title }); }
        seen = prods.items.length;
        const r = await saveCatalog(prods.items.map((p) => normalizeProduct(p, members.get(String(p.id)) ?? [])), true);
        changed = r.changed.length; removed = r.removed;
        // SKU or title changes need no new classification, but reports matching by SKU must see them in a new version.
        await commitVersion(r.metaChanged, "catalog", "Catalog details changed (SKU or title)");
      } else {
        // An unfinished product read would make products look removed: nothing is saved from it.
        problems.push("The store catalog could not be read completely; the saved catalog is unchanged");
      }
    } catch (e) {
      problems.push(redact(e instanceof Error ? e.message : "The store catalog could not be read", 200).replace(/\.$/, ""));
    }
  } else {
    membershipReady = !(await one("select 1 from gift_catalog_collections where removed_at is null and read_at is null limit 1"));
  }

  let classified = 0, failed = 0;
  const cfg = await activeConfig();
  if (!membershipReady) {
    // Classifying before collections are known would classify on partial evidence and again later.
  } else if (!classifierKeyConfigured() || !cfg) {
    problems.push(!cfg ? "No active classifier configuration; products wait unclassified" : "GIFT_CLASSIFIER_API_KEY is not set; products wait unclassified");
  } else {
    const occasions = await occasionList();
    // Catch-all collections (holding at least 90% of the active catalog) carry no evidence about any one product.
    const catchAll = new Set((await query<{ collection_id: string }>(
      `select c.collection_id from gift_catalog_collections c where c.removed_at is null and c.read_at is not null
          and cardinality(c.product_ids) >= 0.9 * greatest(1, (select count(*) from gift_catalog_products where removed_at is null))`)).map((x) => x.collection_id));
    const failedNow = new Set<string>();
    while (now() - start < b.totalMs) {
      const batch = (await pendingProducts(b.batch + failedNow.size)).map((x) => x.product_id).filter((id) => !failedNow.has(id)).slice(0, b.batch);
      if (!batch.length) break;
      const done: string[] = [];
      for (let i = 0; i < batch.length; i += b.concurrency) {
        if (now() - start >= b.totalMs) break;
        await Promise.all(batch.slice(i, i + b.concurrency).map(async (id) => {
          const p = await loadProduct(id);
          if (!p) return;
          try {
            const askedAt = new Date();
            const ai = await classify(p, cfg, occasions, catchAll);
            await applyAutomatic(id, p.content_hash, ai, cfg.version, cfg.rules.threshold, askedAt);
            classified++; done.push(id);
          } catch (e) {
            failed++; failedNow.add(id);
            await recordFailedRun(id, p.content_hash, cfg.version, redact(e instanceof Error ? e.message : "Classification failed", 200)).catch(() => {});
          }
        }));
      }
      await commitVersion(done, "classifier", `Automatic classification (${cfg.version})`);
    }
    if (failed) problems.push(`${failed} product(s) could not be classified this run and will be tried again`);
  }

  const pending = await pendingCount();
  const outcome = problems.length ? (seen || classified ? "partial" : "failed") : "succeeded";
  await query(`update gift_catalog_refreshes set finished_at = now(), outcome = $2, products_seen = $3, products_changed = $4, products_removed = $5,
                 collections_read = $6, classified = $7, classify_failed = $8, pending = $9, error = $10 where id = $1`,
    [refresh!.id, outcome, seen, changed, removed, collectionsRead, classified, failed, pending, problems.length ? problems.join("; ").slice(0, 500) : null]);
  // In the pull runner's terms: problems are reported (source marked failing with the reason); data is always kept.
  return { outcome, problems, results: seen || classified ? [{ outcome: "accepted" }] : [], seen, changed, removed, classified, failed, pending };
}
