// Turns the classifier's structured answer for one product into field values (pure; no database, no network).
//
// For each field:
//   - Manual (locked) values are never replaced.
//   - A value is applied automatically only when it is in the controlled vocabulary, at least one quoted piece of
//     evidence is found in the product's own details, the classifier's confidence reaches the threshold, and no
//     structured fact in the product (its options) contradicts it.
//   - No value or no evidence: the field stays unspecified. Nothing is invented (recipients, plant inclusion, pack
//     quantities, shipping, processing times).
//   - Uncertain, unverifiable or conflicting: Needs review, with the reason. The rest of the product still applies.
//   - The primary revenue group is never forced: anything but a confident, supported answer leaves it Unclassified.
// Structured facts read from variant options (a "With plant" / "Pot only" option, "Pack of 10") are explicit
// evidence: they set variant overrides and outrank a general answer.
import { FIELDS, LIST_FIELDS, VARIANT_FIELDS, FieldKey, FieldStatus, validValue } from "../../shared/giftVocabulary";

export type CatalogVariant = { variant_id: string; title: string; sku: string | null; option_values: string[] };
export type CatalogProduct = {
  product_id: string; handle: string; title: string; product_type: string | null; tags: string[]; body_text: string;
  collections: { id: string; handle: string; title: string }[]; options: { name: string; values: string[] }[]; variants: CatalogVariant[];
};
export type AiField = { value: unknown; evidence?: string[]; confidence?: number; note?: string };
export type AiResult = {
  product: Partial<Record<FieldKey, AiField>>;
  variants?: { variant_id: string; fields: Partial<Record<FieldKey, AiField>> }[];
};
export type Evidence = { source: string; text: string };
export type FieldRow = {
  target_type: "product" | "variant"; target_id: string; field: FieldKey; value: unknown; status: Exclude<FieldStatus, "manual">;
  evidence: Evidence[]; reason: string; confidence: number | null;
};
export type Existing = Map<string, { value: unknown; status: string; locked: boolean }>;
export const rowKey = (t: "product" | "variant", id: string, f: string) => `${t}:${id}:${f}`;

export const DEFAULT_THRESHOLD = 0.8;

const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[’‘`]/g, "'").replace(/[“”]/g, '"')
  .replace(/[^a-z0-9'"$%&+\-/ ]+/g, " ").replace(/\s+/g, " ").trim();

/** Every place a quote may come from, labelled, so evidence can be checked against the product's own details. */
export function productSources(p: CatalogProduct): Evidence[] {
  return [
    { source: "title", text: p.title },
    ...(p.product_type ? [{ source: "product type", text: p.product_type }] : []),
    ...p.tags.map((t) => ({ source: "tag", text: t })),
    ...p.collections.map((c) => ({ source: "collection", text: c.title })),
    ...p.options.map((o) => ({ source: "option", text: `${o.name}: ${o.values.join(", ")}` })),
    ...p.variants.map((v) => ({ source: "variant", text: v.title })),
    { source: "description", text: p.body_text },
  ];
}

/** The quotes found in the product's details (with where they were found); unfound quotes are dropped. */
export function verifyEvidence(p: CatalogProduct, quotes: string[] | undefined, sources = productSources(p)): Evidence[] {
  const out: Evidence[] = [];
  for (const q of quotes ?? []) {
    const nq = norm(String(q));
    if (nq.length < 3) continue;
    const hit = sources.find((s) => norm(s.text).includes(nq));
    if (hit && !out.some((e) => e.text === q)) out.push({ source: hit.source, text: String(q).slice(0, 300) });
  }
  return out;
}

// ------------------------------------------------------------------ structured facts from variant options
const PLANT_WORDS = "(?:succulents?|plants?|air ?plants?|cactus|cacti|greenery)";
const WITH_PLANT = new RegExp(`\\b(?:with|w/|incl(?:udes|uding)?|\\+)\\s*(?:a |an |the |live )?${PLANT_WORDS}\\b`, "i");
const NO_PLANT = new RegExp(`\\b(?:without|no|w/o)\\s+(?:a |an |the )?${PLANT_WORDS}\\b|\\b(?:pot|planter|vase|container)s? only\\b|\\bempty (?:pot|planter)\\b`, "i");
const PACK = /\b(?:pack|bundle|lot|case|box) of (\d{1,4})\b|\b(\d{1,4}) ?(?:-| )?(?:pack|pk|pcs|pieces|count|ct)\b/i;
const SET_OF = /\bset of (\d{1,4})\b/i;
const PERSONALIZATION_OPTION = /personali[sz]|custom|engrav|monogram|\bname\b|message|logo|initial/i;
const NO_PERSONALIZATION = /^(?:no(?: personali[sz]ation)?|none|not personali[sz]ed|without(?: personali[sz]ation)?|blank|plain|standard)$/i;

export type VariantFacts = { plant_included?: { value: "yes" | "no"; text: string }; pack_size?: { value: number; text: string; multipack: boolean };
  no_personalization?: { text: string }; personalized?: { text: string } };

export function variantFacts(p: CatalogProduct, v: CatalogVariant): VariantFacts {
  const f: VariantFacts = {};
  const texts = v.option_values.length ? v.option_values : [v.title];
  for (const t of texts) {
    if (!f.plant_included && NO_PLANT.test(t)) f.plant_included = { value: "no", text: t };
    else if (!f.plant_included && WITH_PLANT.test(t)) f.plant_included = { value: "yes", text: t };
    const m = PACK.exec(t);
    if (!f.pack_size && m) f.pack_size = { value: Number(m[1] ?? m[2]), text: t, multipack: true };
    const s = SET_OF.exec(t);
    if (!f.pack_size && s) f.pack_size = { value: Number(s[1]), text: t, multipack: false };
    if (!f.personalized && /\b(?:personali[sz]ed|custom(?:ized)?|engraved|monogrammed)\b/i.test(t) && !NO_PERSONALIZATION.test(t.trim())) f.personalized = { text: t };
  }
  p.options.forEach((o, i) => {
    const val = v.option_values[i];
    if (val && PERSONALIZATION_OPTION.test(o.name) && NO_PERSONALIZATION.test(val.trim())) f.no_personalization = { text: `${o.name}: ${val}` };
  });
  if (f.pack_size && !(f.pack_size.value >= 1 && f.pack_size.value <= 1000)) delete f.pack_size;
  return f;
}

/** A product option that collects personalization (a name, message or logo) with values other than "none". */
export function hasPersonalizationOption(p: CatalogProduct): string | null {
  const o = p.options.find((x) => PERSONALIZATION_OPTION.test(x.name) && x.values.some((v) => !NO_PERSONALIZATION.test(v.trim())));
  return o ? `${o.name}: ${o.values.join(", ")}` : null;
}

// ------------------------------------------------------------------ one field
function decideField(p: CatalogProduct, field: FieldKey, a: AiField | undefined, threshold: number, occasionIds: ReadonlySet<string>,
  conflict: string | null): Omit<FieldRow, "target_type" | "target_id" | "field"> {
  const isList = LIST_FIELDS.includes(field);
  const empty = !a || a.value === null || a.value === undefined || a.value === "" || (isList && Array.isArray(a.value) && a.value.length === 0);
  const conf = a && typeof a.confidence === "number" && Number.isFinite(a.confidence) ? Math.max(0, Math.min(1, a.confidence)) : null;
  if (empty) {
    if (conflict) return { value: null, status: "needs_review", evidence: [], reason: `Conflict: ${conflict}`, confidence: conf };
    return { value: null, status: "unspecified", evidence: [], reason: a?.note ? String(a.note).slice(0, 300) : "Not supported by the product details.", confidence: conf };
  }
  let value: unknown = a!.value;
  if (isList) value = [...new Set((value as unknown[]).map(String))].sort();
  if (field === "pack_size") value = Number(value);
  if (!validValue(field, value, occasionIds)) {
    return { value: null, status: "needs_review", evidence: [], reason: `The classifier answered "${String(a!.value).slice(0, 60)}", which is not in the shared vocabulary.`, confidence: conf };
  }
  const evidence = verifyEvidence(p, a!.evidence);
  if (!evidence.length) {
    return { value, status: "needs_review", evidence: [], reason: "Suggested, but its evidence was not found in the product details.", confidence: conf };
  }
  if (conflict) return { value, status: "needs_review", evidence, reason: `Conflict: ${conflict}`, confidence: conf };
  if (conf === null || conf < threshold) {
    return { value, status: "needs_review", evidence, reason: `Uncertain (confidence ${conf === null ? "not given" : conf.toFixed(2)}).${a!.note ? ` ${String(a!.note).slice(0, 200)}` : ""}`, confidence: conf };
  }
  return { value, status: "auto", evidence, reason: a!.note ? String(a!.note).slice(0, 300) : "Supported by the quoted product details.", confidence: conf };
}

export type DecideOpts = { threshold?: number; occasionIds: ReadonlySet<string> };

/** All field rows for a product (product defaults plus variant overrides), skipping locked (manual) fields. */
export function decideProduct(p: CatalogProduct, ai: AiResult, existing: Existing, opts: DecideOpts): FieldRow[] {
  const threshold = opts.threshold ?? DEFAULT_THRESHOLD;
  const rows: FieldRow[] = [];
  const locked = (t: "product" | "variant", id: string, f: string) => !!existing.get(rowKey(t, id, f))?.locked;
  const facts = new Map(p.variants.map((v) => [v.variant_id, variantFacts(p, v)]));
  const persOption = hasPersonalizationOption(p);
  const allPlant = [...facts.values()].map((f) => f.plant_included?.value).filter(Boolean);
  const plantMixed = new Set(allPlant).size > 1;

  for (const field of FIELDS) {
    if (locked("product", p.product_id, field)) continue;
    const a = ai.product[field];
    let conflict: string | null = null;
    if (field === "personalization" && persOption && a?.value === "none") conflict = `Answered "none", but the product has a personalization option (${persOption.slice(0, 120)}).`;
    if (field === "plant_included" && plantMixed && (a?.value === "yes" || a?.value === "no"))
      conflict = "The product's variants differ (some with a plant, some without); the variants carry their own value.";
    if (field === "plant_included" && !plantMixed && allPlant.length === p.variants.length && allPlant.length && (a?.value === "yes" || a?.value === "no") && a.value !== allPlant[0])
      conflict = `Answered "${a.value}", but every variant's option says "${allPlant[0]}".`;
    const d = decideField(p, field, a, threshold, opts.occasionIds, conflict);
    // With mixed plant variants the product default is "unknown"; each variant states its own.
    if (field === "plant_included" && plantMixed && d.status !== "auto") {
      rows.push({ target_type: "product", target_id: p.product_id, field, value: "unknown", status: "auto",
        evidence: [], reason: "Varies by variant; see each variant.", confidence: null });
      continue;
    }
    if (field === "accessory_subtype" && ai.product.product_format?.value !== "accessory" && d.value !== null && d.status === "auto") {
      rows.push({ target_type: "product", target_id: p.product_id, field, ...d, status: "needs_review", reason: "Conflict: an accessory subtype was given for a product that is not an accessory." });
      continue;
    }
    rows.push({ target_type: "product", target_id: p.product_id, field, ...d });
  }

  // Variant overrides: structured facts first, then the classifier's own per-variant answers.
  const aiVariants = new Map((ai.variants ?? []).map((v) => [String(v.variant_id), v.fields]));
  for (const v of p.variants) {
    const f = facts.get(v.variant_id)!;
    const av = aiVariants.get(v.variant_id) ?? {};
    for (const field of VARIANT_FIELDS) {
      if (locked("variant", v.variant_id, field)) continue;
      let row: Omit<FieldRow, "target_type" | "target_id" | "field"> | null = null;
      if (field === "plant_included" && f.plant_included) {
        row = { value: f.plant_included.value, status: "auto", evidence: [{ source: "variant option", text: f.plant_included.text }], reason: "Stated in the variant's option.", confidence: 1 };
      } else if (field === "pack_size" && f.pack_size) {
        row = { value: f.pack_size.value, status: "auto", evidence: [{ source: "variant option", text: f.pack_size.text }], reason: "Stated in the variant's option.", confidence: 1 };
      } else if (field === "sales_format" && f.pack_size?.multipack && f.pack_size.value > 1) {
        row = { value: "multipack", status: "auto", evidence: [{ source: "variant option", text: f.pack_size.text }], reason: "Pack of several stated in the variant's option.", confidence: 1 };
      } else if (field === "personalization" && f.no_personalization) {
        row = { value: "none", status: "auto", evidence: [{ source: "variant option", text: f.no_personalization.text }], reason: "This variant is sold without personalization.", confidence: 1 };
      } else if (field === "personalization" && f.personalized && !(av[field] && av[field]!.value && av[field]!.value !== "none")
          && !(ai.product.personalization?.value && ai.product.personalization.value !== "none" && ai.product.personalization.confidence !== undefined && ai.product.personalization.confidence >= threshold)) {
        // The option says this variant is personalized, but nothing says how (name, logo, artwork): ask, never guess.
        row = { value: null, status: "needs_review", evidence: [{ source: "variant option", text: f.personalized.text }],
          reason: "Conflict: the variant's option says it is personalized, but the type of personalization is not stated.", confidence: null };
      } else if (av[field]) {
        const d = decideField(p, field, av[field], threshold, opts.occasionIds, null);
        if (d.status !== "unspecified") row = d;
      }
      if (row) rows.push({ target_type: "variant", target_id: v.variant_id, field, ...row });
    }
  }
  return rows;
}

// ------------------------------------------------------------------ effective classification of a variant
export type FieldState = { value: unknown; status: string; locked: boolean };
/** Variant override (when it holds a value or is locked), else the product default. Revenue group defaults to Unclassified. */
export function effectiveFor(productRows: Map<string, FieldState>, variantRows: Map<string, FieldState>) {
  const out: Record<string, unknown> = {};
  const status: Record<string, string> = {};
  for (const field of FIELDS) {
    const v = variantRows.get(field);
    // A variant row decides for that variant when it holds a value, is locked, or is waiting for review. A variant field
    // in review stays unknown (never the product's value) and keeps its review flag.
    const use = v && (v.locked || v.status === "needs_review" || (v.value !== null && v.value !== undefined)) ? v : productRows.get(field);
    const applied = use && (use.status === "auto" || use.status === "manual") ? use.value : null;
    out[field] = applied ?? (field === "revenue_group" ? "unclassified" : LIST_FIELDS.includes(field) ? [] : null);
    status[field] = use?.status ?? "unspecified";
  }
  return { fields: out, status };
}
