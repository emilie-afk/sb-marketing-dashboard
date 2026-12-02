// Gift catalog access. Classification runs outside the dashboard (a weekly run classifies new products and imports
// the answers); the dashboard holds no AI key, prompt or business rules.
//   GIFT_CATALOG_EDITORS   comma-separated emails allowed to edit (falls back to PLANNING_OWNER_EMAIL). Roles grant nothing.
//   GIFT_IMPORT_SECRET     the weekly run's own credential for the import endpoints (>= 32 random characters)
import { createHash, timingSafeEqual } from "node:crypto";
import { HttpError } from "../http";
import type { Session } from "../auth";

export function editorEmails() {
  const raw = (process.env.GIFT_CATALOG_EDITORS ?? process.env.PLANNING_OWNER_EMAIL ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return new Set(raw);
}
export const isCatalogEditor = (s: Session) => editorEmails().has(s.email.trim().toLowerCase());
export function assertCatalogEditor(s: Session) {
  if (!editorEmails().size) throw new HttpError(403, "forbidden", "Gift catalog editing is not set up (GIFT_CATALOG_EDITORS).");
  if (!isCatalogEditor(s)) throw new HttpError(403, "forbidden", "Only the gift catalog editor can change classifications.");
}

/** True when the request carries the weekly run's import credential. */
export function importAuthorized(req: Request) {
  const secret = process.env.GIFT_IMPORT_SECRET ?? "";
  const m = /^Bearer (.{32,200})$/.exec(req.headers.get("authorization") ?? "");
  if (secret.length < 32 || !m) return false;
  const a = createHash("sha256").update(m[1]).digest(), b = createHash("sha256").update(secret).digest();
  return timingSafeEqual(a, b);
}
