// Gift catalog classification: the controlled vocabulary shared by the Marketing Dashboard (where it is maintained),
// Plant Revenue Breakdown and Gross Profit (which read the same classification version through the authenticated
// gift-classification feed). Only generic codes and labels live here; real product classifications, the classifier
// prompt and business-specific rules are private application data (see server/giftCatalog/config.ts).
//
// Dimensions are kept apart on purpose:
//   occasion (housewarming) ≠ recipient (nurse) ≠ product format (planter) ≠ personalization (custom name)
//   ≠ primary revenue group (corporate gift). A personalized product is not automatically corporate, and a planter
//   without a plant can still be a gift product.

export const VOCAB_VERSION = 1;

export const PRODUCT_FORMATS = {
  gift_box: "Gift box",
  arrangement: "Arrangement",
  plant_in_pot: "Plant in pot",
  plant: "Plant (no pot)",
  planter: "Planter",
  watering_can: "Watering can",
  accessory: "Accessory",
  subscription: "Subscription",
  gift_card: "Gift card",
  other: "Other",
} as const;
export type ProductFormat = keyof typeof PRODUCT_FORMATS;

export const ACCESSORY_SUBTYPES = {
  mug: "Mug",
  candle: "Candle",
  greeting_card: "Greeting card",
  decoration: "Decoration",
  plant_care: "Plant-care item",
  other: "Other",
} as const;
export type AccessorySubtype = keyof typeof ACCESSORY_SUBTYPES;

export const PERSONALIZATION = {
  none: "None",
  preset: "Preset design or message",
  custom_text: "Custom name or message",
  company_logo: "Company logo",
  custom_artwork: "Custom artwork",
} as const;
export type Personalization = keyof typeof PERSONALIZATION;

export const PLANT_INCLUDED = { yes: "Yes", no: "No", unknown: "Unknown" } as const;
export type PlantIncluded = keyof typeof PLANT_INCLUDED;

export const SALES_FORMATS = {
  individual: "Individual",
  multipack: "Multipack",
  gift_set: "Assembled gift set",
  add_on: "Add-on",
} as const;
export type SalesFormat = keyof typeof SALES_FORMATS;

/** Exactly one per sellable variant. "unclassified" is never a guess: its revenue stays visible in reporting. */
export const REVENUE_GROUPS = {
  corporate_gift: "Corporate gift",
  event_gift: "Event gift",
  standard_gift: "Standard gift",
  non_gift: "Non-gift",
  unclassified: "Unclassified",
} as const;
export type RevenueGroup = keyof typeof REVENUE_GROUPS;

/** Recipients. Occasions are the gift calendar's own ids (gift_occasions), so plans and products share them. */
export const RECIPIENTS = {
  nurse: "Nurse",
  teacher: "Teacher",
  doctor: "Doctor",
  caregiver: "Caregiver",
  volunteer: "Volunteer",
  employee: "Employee",
  coworker: "Coworker",
  boss: "Boss or manager",
  client: "Client",
  mother: "Mother",
  father: "Father",
  grandparent: "Grandparent",
  friend: "Friend",
  couple: "Couple",
  partner: "Partner",
  new_homeowner: "New homeowner",
  graduate: "Graduate",
  retiree: "Retiree",
  child: "Child",
  pet_lover: "Pet lover",
  wedding_guest: "Wedding guest",
} as const;
export type Recipient = keyof typeof RECIPIENTS;

export const REVIEW_STATUS = {
  auto: "Applied automatically",
  needs_review: "Needs review",
  manual: "Corrected by hand",
  unspecified: "Not specified",
} as const;
export type FieldStatus = keyof typeof REVIEW_STATUS;

/** Every classified field, in display order. Occasions and recipients hold lists; the rest hold one code. */
export const FIELDS = ["product_format", "accessory_subtype", "personalization", "plant_included", "sales_format", "pack_size",
  "revenue_group", "occasions", "recipients"] as const;
export type FieldKey = (typeof FIELDS)[number];
export const LIST_FIELDS: readonly FieldKey[] = ["occasions", "recipients"];
/** Fields that may differ per variant (a "with plant" option, a personalization option, a pack size). */
export const VARIANT_FIELDS: readonly FieldKey[] = ["personalization", "plant_included", "sales_format", "pack_size", "revenue_group"];

export const FIELD_LABELS: Record<FieldKey, string> = {
  product_format: "Product format", accessory_subtype: "Accessory subtype", personalization: "Personalization",
  plant_included: "Plant included", sales_format: "Sales format", pack_size: "Pack size", revenue_group: "Primary revenue group",
  occasions: "Suitable occasions", recipients: "Suitable recipients",
};

const VOCAB: Partial<Record<FieldKey, Record<string, string>>> = {
  product_format: PRODUCT_FORMATS, accessory_subtype: ACCESSORY_SUBTYPES, personalization: PERSONALIZATION,
  plant_included: PLANT_INCLUDED, sales_format: SALES_FORMATS, revenue_group: REVENUE_GROUPS, recipients: RECIPIENTS,
};

/** Is `v` a valid value for `field`? Occasions are checked against the gift calendar ids passed in. */
export function validValue(field: FieldKey, v: unknown, occasionIds: ReadonlySet<string> = new Set()): boolean {
  if (field === "pack_size") return Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 1000;
  if (field === "occasions") return Array.isArray(v) && v.every((x) => typeof x === "string" && occasionIds.has(x));
  if (field === "recipients") return Array.isArray(v) && v.every((x) => typeof x === "string" && x in RECIPIENTS);
  const vocab = VOCAB[field];
  return !!vocab && typeof v === "string" && v in vocab;
}

export function valueLabel(field: FieldKey, v: unknown, occasionNames: ReadonlyMap<string, string> = new Map()): string {
  if (v === null || v === undefined) return "—";
  if (field === "pack_size") return String(v);
  if (field === "occasions") return (v as string[]).map((x) => occasionNames.get(x) ?? x).join(", ") || "—";
  if (field === "recipients") return (v as string[]).map((x) => (RECIPIENTS as Record<string, string>)[x] ?? x).join(", ") || "—";
  return (VOCAB[field] as Record<string, string> | undefined)?.[v as string] ?? String(v);
}

export const vocabularyExport = () => ({
  version: VOCAB_VERSION,
  product_format: PRODUCT_FORMATS, accessory_subtype: ACCESSORY_SUBTYPES, personalization: PERSONALIZATION,
  plant_included: PLANT_INCLUDED, sales_format: SALES_FORMATS, revenue_group: REVENUE_GROUPS, recipients: RECIPIENTS,
});
