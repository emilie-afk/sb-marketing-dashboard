// Calls the AI classifier for one product and returns its structured answer (per field: value, quoted evidence,
// confidence, note). Only catalog fields are sent: title, product type, tags, collection titles, description text,
// option names and values, and each variant's id, title and option values. Never SKUs, prices, vendors, costs,
// revenue, customers or orders. The prompt, rules and model come from the private configuration (config.ts).
import type { CatalogProduct, AiResult } from "./decide";
import type { ClassifierConfig } from "./config";
import { FIELDS, VARIANT_FIELDS, vocabularyExport } from "../../shared/giftVocabulary";

/** Exactly what leaves the server for classification. */
export function classifierPayload(p: CatalogProduct, maxDescription = 6000, ignoreCollections: ReadonlySet<string> = new Set()) {
  return {
    product_id: p.product_id,
    title: p.title,
    product_type: p.product_type,
    tags: p.tags.slice(0, 80),
    collections: p.collections.filter((c) => !ignoreCollections.has(c.id) && !ignoreCollections.has(c.title)).map((c) => c.title).slice(0, 80),
    description: p.body_text.slice(0, maxDescription),
    options: p.options.map((o) => ({ name: o.name, values: o.values.slice(0, 60) })),
    variants: p.variants.slice(0, 100).map((v) => ({ variant_id: v.variant_id, title: v.title, option_values: v.option_values })),
  };
}

const fieldSchema = { type: "object", properties: {
  value: {}, evidence: { type: "array", items: { type: "string" }, description: "Exact quotes from the product details that support the value." },
  confidence: { type: "number", minimum: 0, maximum: 1 }, note: { type: "string" } }, required: ["value", "evidence", "confidence"] };
const fieldsObject = (keys: readonly string[]) => ({ type: "object", properties: Object.fromEntries(keys.map((k) => [k, fieldSchema])) });

export const TOOL = {
  name: "record_classification",
  description: "Record the gift classification of one product, field by field, using only the shared vocabulary.",
  input_schema: { type: "object", required: ["product"], properties: {
    product: fieldsObject(FIELDS),
    variants: { type: "array", items: { type: "object", required: ["variant_id", "fields"], properties: { variant_id: { type: "string" }, fields: fieldsObject(VARIANT_FIELDS) } } },
  } },
};

type Transport = (body: unknown) => Promise<any>;
const defaultTransport: Transport = async (body) => {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(60_000),
    headers: { "content-type": "application/json", "x-api-key": process.env.GIFT_CLASSIFIER_API_KEY ?? "", "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body),
  });
  if (!r.ok) { await r.body?.cancel().catch(() => {}); throw new Error(`Classifier returned HTTP ${r.status}.`); }
  return r.json();
};
let transport: Transport = defaultTransport;
export function _setClassifierTransportForTests(t: Transport | null) { transport = t ?? defaultTransport; }

/**
 * `ignoreCollections` (ids or titles): collections that say nothing about a product, i.e. catch-all collections holding
 * nearly the whole catalog (worked out by the job) plus any listed in the private rules.
 */
export async function classify(p: CatalogProduct, cfg: ClassifierConfig, occasions: { id: string; name: string }[], ignoreCollections: ReadonlySet<string> = new Set()): Promise<AiResult> {
  const payload = classifierPayload(p, cfg.rules.max_description_chars ?? 6000, new Set([...ignoreCollections, ...(cfg.rules.ignore_collections ?? [])]));
  const body = {
    model: cfg.model, max_tokens: 2500, temperature: 0,
    system: cfg.prompt,
    tools: [TOOL], tool_choice: { type: "tool", name: TOOL.name },
    messages: [{ role: "user", content: JSON.stringify({
      vocabulary: { ...vocabularyExport(), occasions: occasions.map((o) => ({ id: o.id, name: o.name })) },
      examples: cfg.rules.examples ?? [],
      product: payload,
    }) }],
  };
  const res = await transport(body);
  const use = (res?.content ?? []).find((c: any) => c?.type === "tool_use" && c?.name === TOOL.name);
  if (!use || typeof use.input !== "object" || !use.input?.product) throw new Error("The classifier did not return a classification.");
  return { product: use.input.product ?? {}, variants: Array.isArray(use.input.variants) ? use.input.variants : [] };
}
