// Gift catalog classification (synthetic products, ids and figures only).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { freshDb, call, q, closePool } from "./helpers";
import { decideProduct, variantFacts, verifyEvidence, effectiveFor, type CatalogProduct, type AiResult } from "../server/giftCatalog/decide";
import { normalizeProduct } from "../server/giftCatalog/catalog";
import { applyAutomatic, commitVersion, correct, setLock, pendingProducts, loadProduct, StaleAnswerError, _setBulkApplyHookForTests } from "../server/giftCatalog/store";
import { getPool } from "../server/db";

const OCC = new Set(["yr-housewarming", "spring-weddings", "yr-weddings", "national-nurses-week", "christmas", "teacher-appreciation-week"]);
const prod = (id: string, title: string, extra: Partial<CatalogProduct> = {}): CatalogProduct => ({
  product_id: id, handle: `h-${id}`, title, product_type: null, tags: [], body_text: "", collections: [], options: [],
  variants: [{ variant_id: `${id}1`, title: "Default Title", sku: null, option_values: [] }], ...extra,
});
const f = (value: unknown, evidence: string[], confidence = 0.95) => ({ value, evidence, confidence });
const byField = (rows: ReturnType<typeof decideProduct>, field: string, target = "product") => rows.find((r) => r.field === field && r.target_type === target);

describe("decision engine (pure)", () => {
  it("classifies the four title examples automatically", () => {
    const cases: [string, AiResult, Record<string, unknown>][] = [
      ["Personalized Planter for Corporate Favor", { product: { product_format: f("planter", ["Planter"]), personalization: f("custom_text", ["Personalized"]), revenue_group: f("corporate_gift", ["Corporate Favor"]) } },
        { product_format: "planter", personalization: "custom_text", revenue_group: "corporate_gift" }],
      ["Housewarming Watering Can", { product: { product_format: f("watering_can", ["Watering Can"]), occasions: f(["yr-housewarming"], ["Housewarming"]), revenue_group: f("standard_gift", ["Housewarming"]) } },
        { product_format: "watering_can", occasions: ["yr-housewarming"], revenue_group: "standard_gift" }],
      ["Personalized Planter for Nurse", { product: { product_format: f("planter", ["Planter"]), personalization: f("custom_text", ["Personalized"]), recipients: f(["nurse"], ["for Nurse"]), revenue_group: f("standard_gift", ["Planter for Nurse"]) } },
        { product_format: "planter", personalization: "custom_text", recipients: ["nurse"], revenue_group: "standard_gift" }],
      ["Wedding Favor Planter", { product: { product_format: f("planter", ["Planter"]), occasions: f(["yr-weddings"], ["Wedding"]), revenue_group: f("event_gift", ["Wedding Favor"]) } },
        { product_format: "planter", occasions: ["yr-weddings"], revenue_group: "event_gift" }],
    ];
    for (const [title, ai, want] of cases) {
      const rows = decideProduct(prod("100", title), ai, new Map(), { occasionIds: OCC });
      for (const [k, v] of Object.entries(want)) {
        expect(byField(rows, k)?.status, `${title} ${k}`).toBe("auto");
        expect(byField(rows, k)?.value).toEqual(v);
      }
      // Nothing invented: unanswered fields stay unspecified.
      expect(byField(rows, "pack_size")?.status).toBe("unspecified");
      expect(byField(rows, "plant_included")?.value ?? null).toBeNull();
    }
  });

  it("keeps several occasions and recipients on one product, sorted and deduplicated", () => {
    const p = prod("101", "Thank You Mini Planter", { body_text: "A sweet gift for teachers, nurses and coworkers at Christmas or Teacher Appreciation Week." });
    const rows = decideProduct(p, { product: {
      occasions: f(["teacher-appreciation-week", "christmas", "christmas"], ["Christmas", "Teacher Appreciation Week"]),
      recipients: f(["teacher", "nurse", "coworker"], ["teachers, nurses and coworkers"]) } }, new Map(), { occasionIds: OCC });
    expect(byField(rows, "occasions")!.value).toEqual(["christmas", "teacher-appreciation-week"]);
    expect(byField(rows, "recipients")!.value).toEqual(["coworker", "nurse", "teacher"]);
  });

  it("sends unverifiable, uncertain or out-of-vocabulary answers to review; never forces the revenue group", () => {
    const p = prod("102", "Ceramic Pot", { body_text: "Glazed stoneware pot." });
    const rows = decideProduct(p, { product: {
      revenue_group: f("corporate_gift", ["for your whole team"]),     // quote not in the product
      product_format: f("planter", ["Ceramic Pot"], 0.55),             // low confidence
      recipients: f(["astronaut"], ["Pot"]),                           // not in the vocabulary
    } }, new Map(), { occasionIds: OCC });
    expect(byField(rows, "revenue_group")!.status).toBe("needs_review");
    expect(byField(rows, "product_format")!.status).toBe("needs_review");
    expect(byField(rows, "recipients")!).toMatchObject({ status: "needs_review", value: null });
  });

  it("reads plant inclusion, pack size and personalization from variant options (explicit evidence)", () => {
    const p = prod("103", "Personalized Name Planter", {
      options: [{ name: "Style", values: ["With Succulent", "Pot Only"] }, { name: "Personalization", values: ["Add name", "No personalization"] }],
      variants: [
        { variant_id: "1031", title: "With Succulent / Add name", sku: "X-1", option_values: ["With Succulent", "Add name"] },
        { variant_id: "1032", title: "Pot Only / No personalization", sku: "X-2", option_values: ["Pot Only", "No personalization"] },
      ] });
    const rows = decideProduct(p, { product: { personalization: f("custom_text", ["Personalized"]), plant_included: f("yes", ["With Succulent"]) } }, new Map(), { occasionIds: OCC });
    expect(byField(rows, "plant_included")!.value).toBe("unknown");                 // varies by variant
    expect(rows.find((r) => r.target_id === "1031" && r.field === "plant_included")!.value).toBe("yes");
    expect(rows.find((r) => r.target_id === "1032" && r.field === "plant_included")!.value).toBe("no");
    expect(rows.find((r) => r.target_id === "1032" && r.field === "personalization")!.value).toBe("none");
    expect(rows.find((r) => r.target_id === "1031" && r.field === "personalization")).toBeUndefined(); // product default applies
  });

  it("a variant option that says personalized, with no stated type, goes to review instead of inheriting 'none'", () => {
    const p = prod("109", "Demo Echeveria", { options: [{ name: "Style", values: ["Plain Pot", "Personalized Pot"] }],
      variants: [{ variant_id: "1091", title: "Plain Pot", sku: null, option_values: ["Plain Pot"] }, { variant_id: "1092", title: "Personalized Pot", sku: null, option_values: ["Personalized Pot"] }] });
    const rows = decideProduct(p, { product: { personalization: f("none", ["Plain Pot"]) } }, new Map(), { occasionIds: OCC });
    expect(rows.find((r) => r.target_id === "1092" && r.field === "personalization")).toMatchObject({ status: "needs_review", value: null });
    expect(rows.find((r) => r.target_id === "1091" && r.field === "personalization")).toBeUndefined();
    const withAnswer = decideProduct(p, { product: { personalization: f("none", ["Plain Pot"]) },
      variants: [{ variant_id: "1092", fields: { personalization: f("custom_text", ["Personalized Pot"]) } }] }, new Map(), { occasionIds: OCC });
    expect(withAnswer.find((r) => r.target_id === "1092" && r.field === "personalization")).toMatchObject({ status: "auto", value: "custom_text" });
  });

  it("flags multipacks and gift sets, and never invents a pack size", () => {
    const p = prod("104", "Favor Planters", { options: [{ name: "Quantity", values: ["Pack of 10", "Set of 3", "Single"] }],
      variants: [{ variant_id: "1041", title: "Pack of 10", sku: null, option_values: ["Pack of 10"] },
        { variant_id: "1042", title: "Set of 3", sku: null, option_values: ["Set of 3"] },
        { variant_id: "1043", title: "Single", sku: null, option_values: ["Single"] }] });
    expect(variantFacts(p, p.variants[0]).pack_size).toMatchObject({ value: 10, multipack: true });
    expect(variantFacts(p, p.variants[1]).pack_size).toMatchObject({ value: 3, multipack: false });
    expect(variantFacts(p, p.variants[2]).pack_size).toBeUndefined();
    const rows = decideProduct(p, { product: {} }, new Map(), { occasionIds: OCC });
    expect(rows.find((r) => r.target_id === "1041" && r.field === "sales_format")!.value).toBe("multipack");
    expect(rows.find((r) => r.target_id === "1043" && r.field === "pack_size")).toBeUndefined();
  });

  it("puts conflicts with the product's own options in review", () => {
    const p = prod("105", "Engraved Planter", { options: [{ name: "Engraving", values: ["Your text", "None"] }],
      variants: [{ variant_id: "1051", title: "Your text", sku: null, option_values: ["Your text"] }] });
    const rows = decideProduct(p, { product: { personalization: f("none", ["Planter"]) } }, new Map(), { occasionIds: OCC });
    expect(byField(rows, "personalization")).toMatchObject({ status: "needs_review" });
    expect(byField(rows, "personalization")!.reason).toMatch(/^Conflict:/);
    const p2 = prod("106", "Glass Terrarium", { variants: [{ variant_id: "1061", title: "Pot only", sku: null, option_values: ["Pot only"] }] });
    const r2 = decideProduct(p2, { product: { plant_included: f("yes", ["Terrarium"]) } }, new Map(), { occasionIds: OCC });
    expect(byField(r2, "plant_included")!.reason).toMatch(/^Conflict:/);
  });

  it("a variant field in review stays unknown and flagged, never the product's value (release blocker 1)", () => {
    const prodRows = new Map([["personalization", { value: "none", status: "auto", locked: false }], ["revenue_group", { value: "standard_gift", status: "auto", locked: false }]]);
    const variantRows = new Map([["personalization", { value: null, status: "needs_review", locked: false }], ["revenue_group", { value: "corporate_gift", status: "needs_review", locked: false }]]);
    const e = effectiveFor(prodRows, variantRows);
    expect(e.fields.personalization).toBeNull();
    expect(e.status.personalization).toBe("needs_review");
    expect(e.fields.revenue_group).toBe("unclassified");     // uncertain variant revenue group is never the product's
    expect(e.status.revenue_group).toBe("needs_review");
    // An unspecified variant row (no value, not in review) still falls back to the product default.
    const e2 = effectiveFor(prodRows, new Map([["personalization", { value: null, status: "unspecified", locked: false }]]));
    expect(e2.fields.personalization).toBe("none");
  });

  it("does not replace locked fields", () => {
    const rows = decideProduct(prod("107", "Mug"), { product: { revenue_group: f("standard_gift", ["Mug"]) } },
      new Map([["product:107:revenue_group", { value: "non_gift", status: "manual", locked: true }]]), { occasionIds: OCC });
    expect(byField(rows, "revenue_group")).toBeUndefined();
  });

  it("verifies evidence against the product's own text only", () => {
    const p = prod("108", "Desk Buddy Planter", { body_text: "Great for the office." });
    expect(verifyEvidence(p, ["office", "for your boss"]).map((e) => e.text)).toEqual(["office"]);
  });

  it("normalizes catalog details without markup and keeps only catalog fields", () => {
    const n = normalizeProduct({ id: 9001, handle: "x", title: "Mini Pot", body_html: "<p>Cute <b>pot</b></p><script>bad()</script>", tags: "gift, mini",
      variants: [{ id: 90011, title: "Default", sku: "DEMO-SKU", option1: "Default", price: "19.00", vendor: "Some Vendor" } as any],
      options: [{ name: "Title", values: ["Default"] }] } as any, [{ id: "1", handle: "c", title: "Gifts" }]);
    expect(n.body_text).toBe("Cute pot");
    expect(JSON.stringify({ ...n, variant_positions: null })).not.toMatch(/19\.00|Some Vendor|price|vendor/);
    expect(n.variants[0]).toEqual({ variant_id: "90011", title: "Default", sku: "DEMO-SKU", option_values: ["Default"] });
  });
});

// ------------------------------------------------------------------ storage, imports, versions, feed and permissions
const EDITOR = "editor@example.test";
const FEED = "plant_breakdown:pb-feed-secret-0123456789abcdef0123456789";
const IMPORT = "weekly-import-secret-0123456789abcdef0123";
const raw = (id: number, title: string, variants: { id: number; title: string; sku?: string; o?: string }[], body = "") =>
  ({ id, handle: `p-${id}`, title, body_html: body, tags: [], options: [{ name: "Style", values: variants.map((v) => v.o ?? v.title) }],
     variants: variants.map((v, i) => ({ id: v.id, title: v.title, sku: v.sku ?? null, option1: v.o ?? v.title, position: i + 1 })) });
const feed = (path: string, secret = FEED.split(":")[1]) => call(null, "GET", path, undefined, { authorization: `Bearer ${secret}` });
const auth = { authorization: `Bearer ${IMPORT}` };
const postImport = (items: unknown[], run = "weekly-test") => call(null, "POST", "/gift-catalog/import", { run, items }, auth);
const GIFTS = [{ id: 77, handle: "gifts", title: "Gifts" }];
const colsFor = (id: number) => (id === 5001 || id === 5002 ? GIFTS : []);

describe("gift catalog storage, weekly import and API", () => {
  beforeAll(async () => { await freshDb(); });
  afterAll(async () => { await closePool(); });
  beforeEach(() => {
    process.env.GIFT_CATALOG_EDITORS = EDITOR;
    process.env.GIFT_FEED_SECRETS = FEED;
    process.env.GIFT_IMPORT_SECRET = IMPORT;
    process.env.GIFT_CATALOG_STORE_URL = "https://store.example.test";
  });

  const catalog = [
    raw(5001, "Personalized Planter for Nurse", [{ id: 50011, title: "With Succulent", sku: "DUP-1" }, { id: 50012, title: "Pot Only", sku: "DUP-1" }], "<p>A personalized planter for nurse appreciation.</p>"),
    raw(5002, "Housewarming Watering Can", [{ id: 50021, title: "Default Title", sku: "WC-1" }]),
    raw(5003, "Ceramic Pot", [{ id: 50031, title: "Default Title", sku: "CP-1" }]),
  ];
  let aiFor = (title: string): any => title.includes("Nurse")
    ? { product: { product_format: f("planter", ["Planter"]), personalization: f("custom_text", ["Personalized"]), recipients: f(["nurse"], ["for Nurse"]), revenue_group: f("standard_gift", ["Planter for Nurse"]) } }
    : title.includes("Watering") ? { product: { product_format: f("watering_can", ["Watering Can"]), occasions: f(["yr-housewarming"], ["Housewarming"]), revenue_group: f("standard_gift", ["Housewarming"]) } }
    : title === "Demo Echeveria" ? { product: { personalization: f("none", ["Plain Pot"]), revenue_group: f("standard_gift", ["Demo Echeveria"]) } }
    : { product: { product_format: f("planter", ["Pot"], 0.9), revenue_group: f("standard_gift", ["Pot"], 0.4) } };

  const status = async () => {
    const st = await call(null, "GET", "/gift-catalog/import/status", undefined, auth);
    expect(st.status).toBe(200);
    return new Map<string, any>(st.body.products.map((p: any) => [p.product_id, p]));
  };
  /** Builds the import items the weekly run would send (tokens from the status; answers for products that need one, up to `cap`). */
  const prepareRun = async (cat = catalog, cap = 150) => {
    const known = await status();
    let answered = 0;
    const items = cat.map((p) => {
      const k = known.get(String(p.id));
      const needs = !k || k.needs !== null || p.variants.some((v: any) => !k.classified_variant_ids.includes(String(v.id)));
      const answer = needs && answered < cap ? (answered++, aiFor(p.title)) : null;
      return { product: p, collections: colsFor(p.id), revision: k ? k.revision : "new", ...(answer ? { answer } : {}) };
    });
    return { items, answered };
  };
  /** What the weekly run does: read the status, classify only what needs it (new, new variants, re-run requests), send details for the rest. */
  const weeklyRun = async (cat = catalog, run = "weekly-test", cap = 150) => {
    const { items, answered } = await prepareRun(cat, cap);
    const r = await postImport(items, run);
    expect(r.status).toBe(200);
    return { ...r.body, answered };
  };

  it("import endpoints need their own credential; sessions and other secrets are refused", async () => {
    expect((await call(null, "GET", "/gift-catalog/import/status")).status).toBe(401);
    expect((await call("admin", "POST", "/gift-catalog/import", { run: "weekly-test", items: [{}] })).status).toBe(401);
    expect((await call(null, "POST", "/gift-catalog/import", { run: "weekly-test", items: [{}] }, { authorization: `Bearer ${FEED.split(":")[1]}` })).status).toBe(401);
    delete process.env.GIFT_IMPORT_SECRET;
    expect((await call(null, "GET", "/gift-catalog/import/status", undefined, auth)).status).toBe(401);
  });

  it("only the editor email may change anything; admin role grants nothing", async () => {
    expect((await call("admin", "POST", "/gift-catalog/corrections", { items: [{ target_type: "product", target_id: "5003", field: "revenue_group", value: "non_gift" }] })).status).toBe(403);
    expect((await call("viewer", "POST", "/gift-catalog/rerun", { all: true })).status).toBe(403);
    expect((await call("editor", "POST", "/gift-catalog/refresh")).status).toBe(404);              // no in-app refresh or AI
    expect((await call("editor", "POST", "/gift-catalog/classifier-config", { prompt: "x".repeat(30), model: "m" })).status).toBe(404);
  });

  it("first weekly import: clear fields apply, uncertain revenue stays Unclassified; nothing is classified twice", async () => {
    const r = await weeklyRun();
    expect(r).toMatchObject({ classified: 3, details_saved: 0, rejected: 0 });
    expect(r.version).toBe(1);
    const pot = await q("select field, value, status from gift_class_fields where product_id = '5003' order by field");
    expect(pot.find((x) => x.field === "revenue_group")).toMatchObject({ status: "needs_review" });
    const fd = await feed("/gift-classification/v1/variants");
    expect(fd.status).toBe(200);
    const byV = new Map(fd.body.variants.map((v: any) => [v.variant_id, v]));
    expect((byV.get("50031") as any).effective.revenue_group).toBe("unclassified");
    expect((byV.get("50021") as any).effective).toMatchObject({ revenue_group: "standard_gift", occasions: ["yr-housewarming"] });
    expect((byV.get("50011") as any).effective.plant_included).toBe("yes");
    expect((byV.get("50012") as any).effective.plant_included).toBe("no");
    expect((byV.get("50011") as any).sku_unique).toBe(false);
    expect((byV.get("50021") as any).sku_unique).toBe(true);
    // The next week: nothing new, so only details are sent and nothing changes.
    const again = await weeklyRun();
    expect(again).toMatchObject({ answered: 0, classified: 0, details_saved: 3, version: null });
    const last = await call("viewer", "GET", "/gift-catalog");
    expect(last.body.lastImport).toMatchObject({ run: "weekly-test", details_saved: 3 });
  });

  it("invalid items are rejected one by one; answers outside the vocabulary or without evidence go to review", async () => {
    const r = await postImport([{ product: { id: "abc" } }, { product: raw(5009, "Demo Odd Pot", [{ id: 50091, title: "Default Title" }]), collections: [], revision: "new",
      answer: { product: { product_format: f("spaceship", ["Pot"]), revenue_group: f("corporate_gift", ["for your whole team"]) } } }]);
    expect(r.status).toBe(200);
    expect(r.body.results.map((x: any) => x.outcome)).toEqual(["rejected", "classified"]);
    expect(r.body.results[0].error).toMatch(/import format \(product\./);
    // Long tags (as some real products carry) are accepted; a bad item names its product id.
    const longTag = await postImport([{ product: { ...raw(5010, "Demo Subscription Box", [{ id: 50101, title: "Default Title" }]), tags: ["x".repeat(1500)] }, collections: [], revision: "new" },
      { product: { ...raw(5011, "Demo Broken", [{ id: 50111, title: "Default Title" }]), variants: [] }, collections: [], revision: "new" }]);
    expect(longTag.body.results.map((x: any) => [x.product_id, x.outcome])).toEqual([["5010", "details_saved"], ["5011", "rejected"]]);
    await q("delete from gift_class_variant_history where product_id = '5010'");
    await q("delete from gift_catalog_products where product_id = '5010'");
    const rows = await q("select field, value, status from gift_class_fields where product_id = '5009' and field in ('product_format','revenue_group') order by field");
    expect(rows).toEqual([{ field: "product_format", value: null, status: "needs_review" }, { field: "revenue_group", value: "corporate_gift", status: "needs_review" }]);
    expect((await postImport([], "weekly-test")).status).toBe(422);
  });

  it("feed refuses missing or wrong credentials", async () => {
    expect((await call(null, "GET", "/gift-classification/v1/variants")).status).toBe(401);
    expect((await feed("/gift-classification/v1/variants", "wrong-secret-wrong-secret-wrong-secret")).status).toBe(401);
    expect((await call("admin", "GET", "/gift-classification/v1/variants")).status).toBe(401);
  });

  it("corrections lock fields; a re-run request is picked up by the next weekly run and leaves locks; history keeps earlier versions", async () => {
    const before = (await feed("/gift-classification/v1/versions")).body.current;
    const c = await call("editor", "POST", "/gift-catalog/corrections", { items: [{ target_type: "product", target_id: "5003", field: "revenue_group", value: "non_gift" }] });
    expect(c.status).toBe(200);
    expect(c.body.version).toBe(before + 1);
    const rr = await call("editor", "POST", "/gift-catalog/rerun", { product_ids: ["5003"] });
    expect(rr.body.requested).toBe(1);
    const st = await call(null, "GET", "/gift-catalog/import/status", undefined, auth);
    expect(st.body.products.find((p: any) => p.product_id === "5003").needs).toBe("rerun_requested");
    const r = await weeklyRun();
    expect(r.answered).toBe(1);
    expect((await q("select value, status, locked from gift_class_fields where product_id = '5003' and field = 'revenue_group'"))[0])
      .toMatchObject({ value: "non_gift", status: "manual", locked: true });
    const old = await feed(`/gift-classification/v1/variants?version=${before}`);
    expect(old.body.variants.find((v: any) => v.variant_id === "50031").effective.revenue_group).toBe("unclassified");
    const now = await feed("/gift-classification/v1/variants");
    expect(now.body.variants.find((v: any) => v.variant_id === "50031").effective.revenue_group).toBe("non_gift");
    // Unlocking asks the next weekly run to classify it again, which may replace the value.
    await setLock("product", "5003", "revenue_group", false, EDITOR);
    expect((await pendingProducts(10)).map((x) => x.product_id)).toEqual(["5003"]);
    await weeklyRun();
    expect((await q("select status, locked from gift_class_fields where product_id = '5003' and field = 'revenue_group'"))[0]).toMatchObject({ status: "needs_review", locked: false });
    const audit = await q("select action from gift_class_audit where product_id = '5003' order by id");
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["auto", "correct", "rerun", "unlock"]));
  });

  it("a content change without a re-run request is shown as changed and waits; it is not reclassified by the weekly run", async () => {
    const changed = catalog.map((p) => p.id === 5002 ? { ...p, body_html: "<p>Now in copper.</p>" } : p);
    const r = await weeklyRun(changed);
    expect(r.answered).toBe(0);
    const st = await call(null, "GET", "/gift-catalog/import/status", undefined, auth);
    expect(st.body.products.find((p: any) => p.product_id === "5002")).toMatchObject({ classified: true, content_changed_since_classified: true, needs: null });
    expect((await call("viewer", "GET", "/gift-catalog?queue=pending")).body.items.map((x: any) => x.product_id)).toContain("5002");
    await weeklyRun(catalog);       // back to the original details
  });

  it("bulk edit previews first and refuses a stale preview", async () => {
    const body = { product_ids: ["5001", "5002"], field: "occasions", mode: "add", value: ["christmas"] };
    const pv = await call("editor", "POST", "/gift-catalog/bulk/preview", body);
    expect(pv.status).toBe(200);
    expect(pv.body.plan.map((x: any) => x.next)).toEqual([["christmas", "yr-housewarming"], ["christmas"]]);
    expect((await q("select count(*)::int n from gift_class_audit where action = 'bulk'"))[0].n).toBe(0);
    await correct([{ target_type: "product", target_id: "5001", field: "occasions", value: ["national-nurses-week"] }], EDITOR, "correct");
    expect((await call("editor", "POST", "/gift-catalog/bulk/apply", { ...body, token: pv.body.token })).status).toBe(409);
    const pv2 = await call("editor", "POST", "/gift-catalog/bulk/preview", body);
    const ap = await call("editor", "POST", "/gift-catalog/bulk/apply", { ...body, token: pv2.body.token });
    expect(ap.status).toBe(200);
    expect((await q("select value from gift_class_fields where target_id = '5001' and field = 'occasions'"))[0].value).toEqual(["christmas", "national-nurses-week"]);
  });

  it("queues and filters list products; versions only grow when something changed", async () => {
    const rv = await call("viewer", "GET", "/gift-catalog?queue=needs_review");
    expect(rv.body.items.map((x: any) => x.product_id)).toEqual(["5003", "5009"]);
    const un = await call("viewer", "GET", "/gift-catalog?queue=unclassified");
    expect(un.body.items.map((x: any) => x.product_id)).toEqual(["5003", "5009"]);
    const occ = await call("viewer", "GET", "/gift-catalog?occasion=christmas");
    expect(occ.body.items.length).toBe(2);
    const v = (await feed("/gift-classification/v1/versions")).body.current;
    expect(await commitVersion(["5001", "5002", "5003"], "test", "no-op")).toBeNull();
    expect((await feed("/gift-classification/v1/versions")).body.current).toBe(v);
    const detail = await call("viewer", "GET", "/gift-catalog/products/5001");
    expect(detail.body.variants.every((x: any) => x.sku_duplicate)).toBe(true);
    expect(detail.body.canEdit).toBe(false);
  });

  it("a new variant on a known product is classified by the next weekly run", async () => {
    const withNew = catalog.map((p) => p.id === 5002 ? raw(5002, "Housewarming Watering Can", [{ id: 50021, title: "Default Title", sku: "WC-1" }, { id: 50022, title: "Pack of 10", sku: "WC-10" }]) : p);
    const r = await weeklyRun(withNew);
    expect(r.answered).toBe(1);
    const v = (await feed("/gift-classification/v1/variants")).body.variants.find((x: any) => x.variant_id === "50022");
    expect(v.effective).toMatchObject({ pack_size: 10, sales_format: "multipack", revenue_group: "standard_gift" });
  });

  // ---------------------------------------------------------------- release blockers 1-3 and Bulk Apply
  it("blocker 1: a personalized variant in review reaches the feed as unknown with its review flag", async () => {
    await weeklyRun([...catalog, raw(5004, "Demo Echeveria", [{ id: 50041, title: "Plain Pot", sku: "EC-1" }, { id: 50042, title: "Personalized Pot", sku: "EC-2" }], "<p>A demo plant.</p>")]);
    const fd = await feed("/gift-classification/v1/variants");
    const v = fd.body.variants.find((x: any) => x.variant_id === "50042");
    expect(v.effective.personalization).toBeNull();
    expect(v.effective.needs_review).toBe(true);
    expect(fd.body.variants.find((x: any) => x.variant_id === "50041").effective.personalization).toBe("none");
  });

  it("blocker 2: an imported answer waits for a correction in progress and never replaces the lock", async () => {
    const p = (await loadProduct("5003"))!;
    const client = await getPool().connect();
    try {
      await client.query("begin");
      await client.query("select product_id from gift_catalog_products where product_id = '5003' for update");
      await client.query(`insert into gift_class_fields (target_type, target_id, product_id, field, value, status, locked, updated_by)
                          values ('product','5003','5003','product_format','"gift_box"','manual',true,'editor')
                          on conflict (target_type, target_id, field) do update set value = excluded.value, status = 'manual', locked = true`);
      let done = false;
      const auto = applyAutomatic("5003", p.content_hash, { product: { product_format: f("planter", ["Pot"], 0.99) } }, "weekly-test", 0.8).then((r) => { done = true; return r; });
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false);
      await client.query("commit");
      await auto;
    } finally { client.release(); }
    expect((await q("select value, status, locked from gift_class_fields where target_id = '5003' and field = 'product_format'"))[0])
      .toMatchObject({ value: "gift_box", status: "manual", locked: true });
  });

  it("blocker 2: answers for content that changed meanwhile are refused and write nothing", async () => {
    const before = await q("select count(*)::int n from gift_class_runs where product_id = '5002' and outcome = 'classified'");
    await expect(applyAutomatic("5002", "0".repeat(32), { product: { product_format: f("planter", ["Watering Can"]) } }, "weekly-test", 0.8)).rejects.toBeInstanceOf(StaleAnswerError);
    expect(await q("select count(*)::int n from gift_class_runs where product_id = '5002' and outcome = 'classified'")).toEqual(before);
    expect((await q("select value from gift_class_fields where target_id = '5002' and field = 'product_format'"))[0].value).toBe("watering_can");
  });

  it("blocker 3: old versions keep their own SKU, titles and SKU uniqueness after SKU changes and new duplicates", async () => {
    await weeklyRun();
    const v0 = (await feed("/gift-classification/v1/versions")).body.current;
    const at = async (ver: number, id: string) => (await feed(`/gift-classification/v1/variants?version=${ver}`)).body.variants.find((x: any) => x.variant_id === id);
    expect(await at(v0, "50021")).toMatchObject({ sku: "WC-1", sku_unique: true, product_title: "Housewarming Watering Can" });
    const next = [...catalog.map((p) => p.id === 5002 ? { ...p, title: "Housewarming Watering Can (Renamed)", variants: p.variants.map((v: any) => ({ ...v, sku: "WC-2" })) } : p),
      raw(5005, "Demo Mini Pot", [{ id: 50051, title: "Default Title", sku: "CP-1" }])];
    const r = await weeklyRun(next);
    expect(r.answered).toBe(1);                                    // only the new product is classified; the rename is details only
    const v1 = (await feed("/gift-classification/v1/versions")).body.current;
    expect(v1).toBeGreaterThan(v0);
    expect(await at(v1, "50021")).toMatchObject({ sku: "WC-2", sku_unique: true, product_title: "Housewarming Watering Can (Renamed)" });
    expect(await at(v1, "50031")).toMatchObject({ sku: "CP-1", sku_unique: false });
    expect(await at(v0, "50021")).toMatchObject({ sku: "WC-1", sku_unique: true, product_title: "Housewarming Watering Can" });
    expect(await at(v0, "50031")).toMatchObject({ sku: "CP-1", sku_unique: true });
    expect(await at(v0, "50051")).toBeUndefined();
  });

  it("Bulk Apply re-reads under its locks: a correction committed after its first read gives 409 stale_preview and is kept", async () => {
    const body = { product_ids: ["5001", "5002"], field: "recipients", mode: "add", value: ["friend"] };
    const pv = await call("editor", "POST", "/gift-catalog/bulk/preview", body);
    expect(pv.status).toBe(200);
    const auditBefore = (await q("select count(*)::int n from gift_class_audit where action = 'bulk'"))[0].n;
    let hookRan = false;
    _setBulkApplyHookForTests(async () => {
      hookRan = true;
      await correct([{ target_type: "product", target_id: "5002", field: "recipients", value: ["new_homeowner"] }], EDITOR, "correct");
    });
    try {
      const ap = await call("editor", "POST", "/gift-catalog/bulk/apply", { ...body, token: pv.body.token });
      expect(hookRan).toBe(true);
      expect(ap.status).toBe(409);
      expect(ap.body.error.code).toBe("stale_preview");
    } finally { _setBulkApplyHookForTests(null); }
    expect((await q("select value, status, locked from gift_class_fields where target_id = '5002' and field = 'recipients'"))[0])
      .toMatchObject({ value: ["new_homeowner"], status: "manual", locked: true });
    expect((await q("select count(*)::int n from gift_class_audit where action = 'bulk'"))[0].n).toBe(auditBefore);
    const pv2 = await call("editor", "POST", "/gift-catalog/bulk/preview", body);
    expect(pv2.body.plan.find((x: any) => x.product_id === "5002").next).toEqual(["friend", "new_homeowner"]);
    const ap2 = await call("editor", "POST", "/gift-catalog/bulk/apply", { ...body, token: pv2.body.token });
    expect(ap2.status).toBe(200);
    expect((await q("select value from gift_class_fields where target_id = '5002' and field = 'recipients'"))[0].value).toEqual(["friend", "new_homeowner"]);
  });

  // ---------------------------------------------------------------- review 3: deferred variants and outdated imports
  it("a product deferred past the per-run limit keeps its new variants in the queue until it is classified", async () => {
    const withNew = catalog.map((p) => p.id === 5001 ? raw(5001, "Personalized Planter for Nurse",
      [{ id: 50011, title: "With Succulent", sku: "DUP-1" }, { id: 50012, title: "Pot Only", sku: "DUP-1" }, { id: 50013, title: "Pack of 5", sku: "PN-5" }],
      "<p>A personalized planter for nurse appreciation.</p>") : p);
    // Run 1: nothing may be classified (limit 0), so the new variant only arrives as catalog details.
    const r1 = await weeklyRun(withNew, "weekly-test", 0);
    expect(r1.answered).toBe(0);
    expect((await status()).get("5001").needs).toBe("new_variants");     // still queued although the variant is now known
    // Run 2: it is classified and leaves the queue.
    const r2 = await weeklyRun(withNew);
    expect(r2.answered).toBe(1);
    expect((await status()).get("5001").needs).toBeNull();
    const v = (await feed("/gift-classification/v1/variants")).body.variants.find((x: any) => x.variant_id === "50013");
    expect(v.effective).toMatchObject({ pack_size: 5, sales_format: "multipack" });
  });

  it("a delayed import is refused whole after a newer import or a re-run request, without touching details or the request", async () => {
    // Two runs prepared from the same status: the older one is delayed.
    const older = await prepareRun(catalog.map((p) => p.id === 5002 ? { ...p, title: "Housewarming Watering Can (old copy)" } : p));
    const rerunFirst = await prepareRun();
    // 5002 needs an answer in both, so force one in each (the editor asked for a re-run).
    await call("editor", "POST", "/gift-catalog/rerun", { product_ids: ["5002"] });
    const fresh = await prepareRun();
    const freshItem = fresh.items.find((x: any) => x.product.id === 5002)!;
    expect(freshItem.answer).toBeTruthy();
    // The newer import lands first.
    const newer = await postImport([{ ...freshItem, answer: { product: { product_format: f("watering_can", ["Watering Can"]), recipients: f(["new_homeowner"], ["Housewarming"]),
      revenue_group: f("standard_gift", ["Housewarming"]) } } }], "weekly-new");
    expect(newer.body.results[0].outcome).toBe("classified");
    // The delayed one (prepared before the re-run request and before the newer import) arrives: refused, nothing changes.
    const oldItem = { ...older.items.find((x: any) => x.product.id === 5002)!, answer: { product: { product_format: f("planter", ["Watering Can"]), revenue_group: f("event_gift", ["Watering Can"]) } } };
    const late = await postImport([oldItem], "weekly-old");
    expect(late.body.results[0]).toMatchObject({ outcome: "rejected" });
    expect(late.body.results[0].error).toMatch(/^Outdated/);
    expect(late.body.version).toBeNull();
    expect((await q("select title from gift_catalog_products where product_id = '5002'"))[0].title).toBe("Housewarming Watering Can");
    expect((await q("select value from gift_class_fields where target_type = 'product' and target_id = '5002' and field = 'product_format'"))[0].value).toBe("watering_can");
    expect((await q("select value from gift_class_fields where target_type = 'product' and target_id = '5002' and field = 'revenue_group'"))[0].value).toBe("standard_gift");
    // A re-run requested after an import was prepared: that import is refused and the request stays pending.
    const prepared = await prepareRun();
    await call("editor", "POST", "/gift-catalog/rerun", { product_ids: ["5002"] });
    const stale = prepared.items.find((x: any) => x.product.id === 5002)!;
    const r = await postImport([{ ...stale, answer: aiFor("Housewarming Watering Can") }], "weekly-stale");
    expect(r.body.results[0].outcome).toBe("rejected");
    expect((await status()).get("5002").needs).toBe("rerun_requested");
    // A details-only item from an outdated read is refused too (its title would roll back the catalog).
    const r2 = await postImport([{ ...rerunFirst.items.find((x: any) => x.product.id === 5002)!, product: { ...catalog[1], title: "Stale title" } }], "weekly-stale");
    expect(r2.body.results[0].outcome).toBe("rejected");
    expect((await q("select title from gift_catalog_products where product_id = '5002'"))[0].title).toBe("Housewarming Watering Can");
    // A fresh run settles it.
    const settle = await weeklyRun();
    expect(settle.rejected).toBe(0);
    expect((await status()).get("5002").needs).toBeNull();
  });
});
