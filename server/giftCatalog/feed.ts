// Authenticated gift-classification feed for Plant Revenue Breakdown and Gross Profit (server to server, read-only).
//   GIFT_FEED_SECRETS   "consumer:secret,consumer:secret" — one revocable secret per consuming app (min 32 chars each)
//
// GET /api/gift-classification/v1/versions                → { current, vocab_version, versions: [...] }
// GET /api/gift-classification/v1/variants?version=N&cursor=<variant id>
//     → the effective classification of every variant as it stood at version N (default: current), 1,000 per page.
// Matching rules for consumers (also returned as `matching`): match sales lines by variant id. A SKU may be used only
// when `sku_unique` is true. Never match by title: lines that cannot be matched stay Unclassified, with their revenue
// shown. A variant flagged `needs_review` counts its unresolved fields as unknown, never guessed.
import { createHash, timingSafeEqual } from "node:crypto";
import { query, one } from "../db";
import { HttpError, json } from "../http";
import { hit } from "../rateLimit";
import { VOCAB_VERSION, vocabularyExport } from "../../shared/giftVocabulary";
import { currentVersion } from "./store";

const MATCHING = "Match by variant_id. Use sku only when sku_unique is true. Never match by title. Unmatched lines are Unclassified.";

function consumers() {
  const out = new Map<string, Buffer>();
  for (const part of (process.env.GIFT_FEED_SECRETS ?? "").split(",")) {
    const i = part.indexOf(":");
    if (i < 1) continue;
    const name = part.slice(0, i).trim(), secret = part.slice(i + 1).trim();
    if (/^[a-z_]{2,40}$/.test(name) && secret.length >= 32) out.set(name, createHash("sha256").update(secret).digest());
  }
  return out;
}

function consumerOf(req: Request) {
  const m = /^Bearer (.{32,200})$/.exec(req.headers.get("authorization") ?? "");
  if (!m) return null;
  const got = createHash("sha256").update(m[1]).digest();
  for (const [name, want] of consumers()) if (timingSafeEqual(got, want)) return name;
  return null;
}

export async function handleGiftFeed(req: Request, path: string) {
  if (req.method !== "GET") throw new HttpError(405, "method_not_allowed", "Method not allowed.");
  const consumer = consumerOf(req);
  if (!consumer) throw new HttpError(401, "unauthorized", "A valid feed credential is required.");
  await hit({ bucket: `giftfeed:${consumer}`, limit: 600, windowSec: 3600 });
  const url = new URL(req.url);
  const current = await currentVersion();
  if (path === "/gift-classification/v1/versions") {
    const versions = await query<any>("select version, to_char(created_at at time zone 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') created_at, reason, changed_variants from gift_class_versions order by version desc limit 200");
    return json({ ok: true, schema_version: 1, current, vocab_version: VOCAB_VERSION, vocabulary: vocabularyExport(), versions, matching: MATCHING });
  }
  if (path !== "/gift-classification/v1/variants") throw new HttpError(404, "not_found", "No such endpoint.");
  const vRaw = url.searchParams.get("version");
  const version = vRaw === null ? current : Number(vRaw);
  if (!Number.isInteger(version) || version < 0 || version > current) throw new HttpError(400, "invalid_request", "Unknown classification version.");
  const cursor = url.searchParams.get("cursor") ?? "";
  if (cursor && !/^[0-9]{1,20}$/.test(cursor)) throw new HttpError(400, "invalid_request", "Bad cursor.");
  const rows = await query<any>(
    // Everything comes from the version's own history rows (classification and matching details), never today's catalog.
    `with h as (select distinct on (variant_id) variant_id, product_id, effective, match, version from gift_class_variant_history
                 where version <= $1 order by variant_id, version desc)
     select h.variant_id, h.product_id, h.effective, h.version as since_version, h.match->>'sku' sku, h.match->>'product_title' product_title,
            h.match->>'variant_title' variant_title, coalesce((h.match->>'sku_unique')::boolean, false) sku_unique
       from h where ($2 = '' or h.variant_id::numeric > $2::numeric) order by h.variant_id::numeric limit 1001`, [version, cursor]);
  const page = rows.slice(0, 1000);
  const generated = (await one<{ t: string }>("select to_char(now() at time zone 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') t"))!.t;
  return json({ ok: true, schema_version: 1, version, current, vocab_version: VOCAB_VERSION, generated_at: generated, matching: MATCHING,
    variants: page, next_cursor: rows.length > 1000 ? page[page.length - 1].variant_id : null });
}
