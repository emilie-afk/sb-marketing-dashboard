// Private classifier configuration: the prompt, business-specific rules and model live only in the database
// (gift_classifier_config), uploaded by the catalog editor. The repository holds no prompt and no business rules.
//   GIFT_CLASSIFIER_API_KEY   the AI provider key (runtime configuration only)
//   GIFT_CATALOG_EDITORS      comma-separated emails allowed to edit (falls back to PLANNING_OWNER_EMAIL). Roles grant nothing.
import { createHash } from "node:crypto";
import { one, query } from "../db";
import { HttpError, badRequest } from "../http";
import type { Session } from "../auth";
import { VOCAB_VERSION } from "../../shared/giftVocabulary";

/** Bumped when the decision engine's own logic changes; part of every classifier version. */
export const ENGINE_VERSION = 1;

export type Rules = {
  threshold?: number;                 // confidence needed to apply automatically (0.5–0.99); default 0.8
  examples?: { text: string; fields: Record<string, unknown> }[];   // private worked examples sent with the prompt
  max_description_chars?: number;
  ignore_collections?: string[];      // collection titles never sent (e.g. internal or catch-all collections)
};
export type ClassifierConfig = { version: string; prompt: string; rules: Rules; model: string };

export function editorEmails() {
  const raw = (process.env.GIFT_CATALOG_EDITORS ?? process.env.PLANNING_OWNER_EMAIL ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return new Set(raw);
}
export const isCatalogEditor = (s: Session) => editorEmails().has(s.email.trim().toLowerCase());
export function assertCatalogEditor(s: Session) {
  if (!editorEmails().size) throw new HttpError(403, "forbidden", "Gift catalog editing is not set up (GIFT_CATALOG_EDITORS).");
  if (!isCatalogEditor(s)) throw new HttpError(403, "forbidden", "Only the gift catalog editor can change classifications.");
}

export const classifierKeyConfigured = () => (process.env.GIFT_CLASSIFIER_API_KEY ?? "").length >= 20;

export function configVersion(c: { prompt: string; rules: Rules; model: string }) {
  const h = createHash("sha256").update(JSON.stringify([c.prompt, c.rules, c.model, VOCAB_VERSION, ENGINE_VERSION])).digest("hex").slice(0, 12);
  return `gc-${h}`;
}

export async function activeConfig(): Promise<ClassifierConfig | null> {
  return one<ClassifierConfig>("select version, prompt, rules, model from gift_classifier_config where active");
}

function checkRules(r: unknown): Rules {
  if (r === undefined || r === null) return {};
  if (typeof r !== "object" || Array.isArray(r)) throw badRequest("rules must be an object.");
  const o = r as Record<string, unknown>;
  if (o.threshold !== undefined && !(typeof o.threshold === "number" && o.threshold >= 0.5 && o.threshold <= 0.99)) throw badRequest("rules.threshold must be between 0.5 and 0.99.");
  if (o.examples !== undefined && !(Array.isArray(o.examples) && o.examples.length <= 60)) throw badRequest("rules.examples must be a list of at most 60.");
  if (JSON.stringify(o).length > 200_000) throw badRequest("rules are too large.");
  return o as Rules;
}

/** Stores a new configuration and makes it active. Returns only its version: the content is never sent back. */
export async function uploadConfig(body: any, actor: string) {
  const prompt = typeof body?.prompt === "string" ? body.prompt : "";
  const model = typeof body?.model === "string" ? body.model.trim() : "";
  if (prompt.length < 20 || prompt.length > 60_000) throw badRequest("prompt must be 20 to 60,000 characters.");
  if (!model || model.length > 120 || !/^[A-Za-z0-9._:-]+$/.test(model)) throw badRequest("model must be a model identifier.");
  const rules = checkRules(body?.rules);
  const version = configVersion({ prompt, rules, model });
  await query("update gift_classifier_config set active = false where active and version <> $1", [version]);
  await query(`insert into gift_classifier_config (version, prompt, rules, model, active, created_by) values ($1,$2,$3,$4,true,$5)
               on conflict (version) do update set active = true`, [version, prompt, JSON.stringify(rules), model, actor]);
  return { version };
}
