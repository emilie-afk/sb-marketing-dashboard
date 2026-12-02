// Normalizes catalog details sent by the weekly classification run (the store's own product JSON plus the product's
// collections). The dashboard never reads the store itself.
//   GIFT_CATALOG_STORE_URL   optional storefront origin (https), used only to link each product to its store page.
// Identity is the store's numeric product and variant ids, never titles or SKUs.
import { createHash } from "node:crypto";
import type { CatalogProduct } from "./decide";

export const storeOrigin = () => {
  const v = (process.env.GIFT_CATALOG_STORE_URL ?? "").trim().replace(/\/$/, "");
  try { const u = new URL(v); return u.protocol === "https:" && !u.pathname.replace(/\/$/, "") ? u.origin : null; } catch { return null; }
};

export type RawProduct = {
  id: number | string; handle: string; title: string; product_type?: string | null; tags?: string[] | string; body_html?: string | null;
  options?: { name: string; values?: string[] }[]; images?: { src: string }[];
  variants?: { id: number | string; title: string; sku?: string | null; option1?: string | null; option2?: string | null; option3?: string | null; position?: number }[];
};
export type NormalizedProduct = CatalogProduct & { image_url: string | null; content_hash: string; variant_positions: Map<string, number> };

/** Description text without markup (scripts and styles dropped, entities decoded, whitespace collapsed). */
export function htmlToText(html: string | null | undefined) {
  return String(html ?? "")
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&rsquo;|&lsquo;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim().slice(0, 20_000);
}

export function normalizeProduct(p: RawProduct, collections: { id: string; handle: string; title: string }[]): NormalizedProduct {
  const tags = Array.isArray(p.tags) ? p.tags : String(p.tags ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  const options = (p.options ?? []).map((o) => ({ name: String(o.name), values: (o.values ?? []).map(String) }));
  const variants = (p.variants ?? []).map((v) => ({
    variant_id: String(v.id), title: String(v.title), sku: v.sku ? String(v.sku).trim() || null : null,
    option_values: [v.option1, v.option2, v.option3].filter((x): x is string => typeof x === "string" && x !== ""),
  }));
  const cols = [...collections].sort((a, b) => a.id.localeCompare(b.id));
  const base = {
    product_id: String(p.id), handle: String(p.handle), title: String(p.title), product_type: p.product_type ? String(p.product_type) : null,
    tags: [...tags].sort(), body_text: htmlToText(p.body_html), collections: cols, options, variants,
  };
  // What the classifier reads. A change to any of it reclassifies the product.
  const content_hash = createHash("sha256").update(JSON.stringify([base.title, base.product_type, base.tags, base.body_text,
    cols.map((c) => c.title), options, variants.map((v) => [v.variant_id, v.title, v.option_values])])).digest("hex").slice(0, 32);
  return { ...base, image_url: p.images?.[0]?.src ?? null, content_hash,
    variant_positions: new Map((p.variants ?? []).map((v, i) => [String(v.id), v.position ?? i + 1])) };
}
