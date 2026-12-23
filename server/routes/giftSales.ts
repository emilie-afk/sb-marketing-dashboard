// Gift sales (Reports → Gift products): source status and exceptions for the team; private settings for admins.
// Classification revisions are automatic. Ingestion has its own credential (server/giftSales/store.ts), never a session.
import type { Router } from "../router";
import { readJson, badRequest } from "../http";
import { audit } from "../audit";
import { giftSalesFor, giftSalesStatus, saveSettings } from "../giftSales/store";
import { isIsoDate } from "../../shared/dates";

export function registerGiftSales(r: Router) {
  r.get("/gift-sales/status", async () => giftSalesStatus());
  r.get("/gift-sales/section", async ({ url }) => {
    const start = url.searchParams.get("start"), end = url.searchParams.get("end");
    if (!isIsoDate(start) || !isIsoDate(end) || end < start) throw badRequest("Give start and end as YYYY-MM-DD.");
    return giftSalesFor({ start, end });
  });
  r.post("/gift-sales/settings", async ({ req, session }) => {
    const saved = await saveSettings(await readJson(req, 50_000));
    await audit(session.email, "gift_sales.settings", "source", "shopify.gift_sales", { corporate_channels: saved.corporate_channels.length, service_products: saved.service_product_ids.length });
    return saved;
  }, "admin");
}
