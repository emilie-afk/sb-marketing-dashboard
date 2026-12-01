// Gift catalog classification (synthetic products, ids and figures only).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { freshDb, call, q, closePool } from "./helpers";
import { decideProduct, variantFacts, verifyEvidence, effectiveFor, type CatalogProduct, type AiResult } from "../server/giftCatalog/decide";
import { normalizeProduct, _setStorefrontFetcherForTests } from "../server/giftCatalog/storefront";
import { classifierPayload, _setClassifierTransportForTests } from "../server/giftCatalog/classifier";
import { saveCatalog, applyAutomatic, commitVersion, correct, setLock, pendingProducts, loadProduct, StaleAnswerError, _setBulkApplyHookForTests } from "../server/giftCatalog/store";
import { getPool } from "../server/db";
import { runGiftCatalog } from "../server/giftCatalog/job";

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

  it("sends only catalog fields to the classifier", () => {
    const n = normalizeProduct({ id: 9001, handle: "x", title: "Mini Pot", body_html: "<p>Cute <b>pot</b></p><script>bad()</script>", tags: "gift, mini",
      variants: [{ id: 90011, title: "Default", sku: "SECRET-SKU", option1: "Default", price: "19.00", vendor: "Some Supplier" } as any],
      options: [{ name: "Title", values: ["Default"] }] } as any, [{ id: "1", handle: "c", title: "Gifts" }]);
    const payload = JSON.stringify(classifierPayload(n));
    expect(payload).not.toMatch(/SECRET-SKU|19\.00|Supplier|price|vendor|sku/i);
    expect(payload).toContain("Cute pot");
    expect(payload).not.toContain("bad()");
    expect(JSON.stringify(classifierPayload(n, 6000, new Set(["1"])))).not.toContain("Gifts");
  });
});

// ------------------------------------------------------------------ storage, versions, feed and permissions
const EDITOR = "editor@example.test";
const FEED = "plant_breakdown:pb-feed-secret-0123456789abcdef0123456789";
const raw = (id: number, title: string, variants: { id: number; title: string; sku?: string; o?: string }[], body = "") =>
  ({ id, handle: `p-${id}`, title, body_html: body, tags: [], options: [{ name: "Style", values: variants.map((v) => v.o ?? v.title) }],
     variants: variants.map((v, i) => ({ id: v.id, title: v.title, sku: v.sku ?? null, option1: v.o ?? v.title, position: i + 1 })) });
const feed = (path: string, secret = FEED.split(":")[1]) => call(null, "GET", path, undefined, { authorization: `Bearer ${secret}` });

describe("gift catalog storage and API", () => {
  beforeAll(async () => { await freshDb(); });
  afterAll(async () => { _setStorefrontFetcherForTests(null); _setClassifierTransportForTests(null); await closePool(); });
  beforeEach(() => {
    process.env.GIFT_CATALOG_EDITORS = EDITOR;
    process.env.GIFT_FEED_SECRETS = FEED;
    process.env.GIFT_CATALOG_STORE_URL = "https://store.example.test";
    process.env.GIFT_CLASSIFIER_API_KEY = "test-key-not-real-0123456789";
  });

  const catalog = [
    raw(5001, "Personalized Planter for Nurse", [{ id: 50011, title: "With Succulent", sku: "DUP-1" }, { id: 50012, title: "Pot Only", sku: "DUP-1" }], "<p>A personalized planter for nurse appreciation.</p>"),
    raw(5002, "Housewarming Watering Can", [{ id: 50021, title: "Default Title", sku: "WC-1" }]),
    raw(5003, "Ceramic Pot", [{ id: 50031, title: "Default Title", sku: "CP-1" }]),
  ];
  const aiFor = (title: string): any => title.includes("Nurse")
    ? { product: { product_format: f("planter", ["Planter"]), personalization: f("custom_text", ["Personalized"]), recipients: f(["nurse"], ["for Nurse"]), revenue_group: f("standard_gift", ["Planter for Nurse"]) } }
    : title.includes("Watering") ? { product: { product_format: f("watering_can", ["Watering Can"]), occasions: f(["yr-housewarming"], ["Housewarming"]), revenue_group: f("standard_gift", ["Housewarming"]) } }
    : { product: { product_format: f("planter", ["Pot"], 0.9), revenue_group: f("standard_gift", ["Pot"], 0.4) } };
  let calls = 0;
  const installFakes = (cat = catalog) => {
    _setStorefrontFetcherForTests(async (url) => {
      if (url.includes("/collections.json")) return { collections: [{ id: 77, handle: "gifts", title: "Gifts" }] };
      if (url.includes("/collections/gifts/products.json")) return { products: [{ id: 5001 }, { id: 5002 }] };
      return { products: url.includes("page=1") ? cat : [] };
    });
    _setClassifierTransportForTests(async (body: any) => {
      calls++;
      const product = JSON.parse(body.messages[0].content).product;
      expect(JSON.stringify(product)).not.toMatch(/DUP-1|WC-1|CP-1/);       // no SKUs leave the server
      return { content: [{ type: "tool_use", name: "record_classification", input: aiFor(product.title) }] };
    });
  };

  it("needs the private configuration before classifying; the configuration is write-only", async () => {
    installFakes();
    const r0 = await runGiftCatalog("test");
    expect(r0.classified).toBe(0);
    expect(r0.problems.join(" ")).toMatch(/No active classifier configuration/);
    const up = await call("editor", "POST", "/gift-catalog/classifier-config", { prompt: "Synthetic test prompt for classification.", model: "test-model", rules: { threshold: 0.8 } });
    expect(up.status).toBe(200);
    expect(Object.keys(up.body)).toEqual(["version"]);
    const list = await call("viewer", "GET", "/gift-catalog");
    expect(JSON.stringify(list.body)).not.toContain("Synthetic test prompt");
    expect(list.body.classifier.configVersion).toBe(up.body.version);
  });

  it("only the editor email may change anything; admin role grants nothing", async () => {
    expect((await call("admin", "POST", "/gift-catalog/classifier-config", { prompt: "x".repeat(30), model: "m" })).status).toBe(403);
    expect((await call("admin", "POST", "/gift-catalog/corrections", { items: [{ target_type: "product", target_id: "5003", field: "revenue_group", value: "non_gift" }] })).status).toBe(403);
    expect((await call("viewer", "POST", "/gift-catalog/refresh")).status).toBe(403);
  });

  it("backfills automatically: clear fields apply, uncertain revenue stays Unclassified", async () => {
    installFakes();
    const r = await runGiftCatalog("test");
    expect(r.classified).toBe(3);
    expect(r.pending).toBe(0);
    const pot = await q("select field, value, status from gift_class_fields where product_id = '5003' order by field");
    expect(pot.find((x) => x.field === "revenue_group")).toMatchObject({ status: "needs_review" });
    const fd = await feed("/gift-classification/v1/variants");
    expect(fd.status).toBe(200);
    const byV = new Map(fd.body.variants.map((v: any) => [v.variant_id, v]));
    expect((byV.get("50031") as any).effective.revenue_group).toBe("unclassified");
    expect((byV.get("50021") as any).effective).toMatchObject({ revenue_group: "standard_gift", occasions: ["yr-housewarming"] });
    expect((byV.get("50011") as any).effective.plant_included).toBe("yes");
    expect((byV.get("50012") as any).effective.plant_included).toBe("no");
    // Duplicate SKUs cannot be used for matching.
    expect((byV.get("50011") as any).sku_unique).toBe(false);
    expect((byV.get("50021") as any).sku_unique).toBe(true);
    // A second run with nothing changed classifies nothing.
    calls = 0;
    expect((await runGiftCatalog("test")).classified).toBe(0);
    expect(calls).toBe(0);
  });

  it("feed refuses missing or wrong credentials", async () => {
    expect((await call(null, "GET", "/gift-classification/v1/variants")).status).toBe(401);
    expect((await feed("/gift-classification/v1/variants", "wrong-secret-wrong-secret-wrong-secret")).status).toBe(401);
    expect((await call("admin", "GET", "/gift-classification/v1/variants")).status).toBe(401);
  });

  it("corrections lock fields that survive content changes; history keeps the earlier version", async () => {
    installFakes();
    const before = (await feed("/gift-classification/v1/versions")).body.current;
    const c = await call("editor", "POST", "/gift-catalog/corrections", { items: [{ target_type: "product", target_id: "5003", field: "revenue_group", value: "non_gift" }] });
    expect(c.status).toBe(200);
    expect(c.body.version).toBe(before + 1);
    // The product's description changes: it is reclassified automatically, but the locked field stays.
    const changed = catalog.map((p) => p.id === 5003 ? { ...p, body_html: "<p>Now glazed blue.</p>" } : p);
    installFakes(changed);
    const r = await runGiftCatalog("test");
    expect(r.changed).toBe(1);
    expect(r.classified).toBe(1);
    const row = (await q("select value, status, locked from gift_class_fields where product_id = '5003' and field = 'revenue_group'"))[0];
    expect(row).toMatchObject({ value: "non_gift", status: "manual", locked: true });
    // Reading the earlier version gives exactly what it said then.
    const old = await feed(`/gift-classification/v1/variants?version=${before}`);
    expect(old.body.variants.find((v: any) => v.variant_id === "50031").effective.revenue_group).toBe("unclassified");
    const now = await feed("/gift-classification/v1/variants");
    expect(now.body.variants.find((v: any) => v.variant_id === "50031").effective.revenue_group).toBe("non_gift");
    // Unlocking asks for a new automatic run, which may replace the value.
    await setLock("product", "5003", "revenue_group", false, EDITOR);
    expect((await pendingProducts(10)).map((x) => x.product_id)).toEqual(["5003"]);
    await runGiftCatalog("test", { skipRead: true });
    const after = (await q("select status, locked from gift_class_fields where product_id = '5003' and field = 'revenue_group'"))[0];
    expect(after).toMatchObject({ status: "needs_review", locked: false });
    const audit = await q("select action from gift_class_audit where product_id = '5003' order by id");
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["auto", "correct", "unlock"]));
  });

  it("bulk edit previews first and refuses a stale preview", async () => {
    const body = { product_ids: ["5001", "5002"], field: "occasions", mode: "add", value: ["christmas"] };
    const pv = await call("editor", "POST", "/gift-catalog/bulk/preview", body);
    expect(pv.status).toBe(200);
    expect(pv.body.plan.map((x: any) => x.next)).toEqual([["christmas", "yr-housewarming"], ["christmas"]]);
    expect((await q("select count(*)::int n from gift_class_audit where action = 'bulk'"))[0].n).toBe(0);   // preview writes nothing
    await correct([{ target_type: "product", target_id: "5001", field: "occasions", value: ["national-nurses-week"] }], EDITOR, "correct");
    expect((await call("editor", "POST", "/gift-catalog/bulk/apply", { ...body, token: pv.body.token })).status).toBe(409);
    const pv2 = await call("editor", "POST", "/gift-catalog/bulk/preview", body);
    const ap = await call("editor", "POST", "/gift-catalog/bulk/apply", { ...body, token: pv2.body.token });
    expect(ap.status).toBe(200);
    const occ = (await q("select value from gift_class_fields where target_id = '5001' and field = 'occasions'"))[0].value;
    expect(occ).toEqual(["christmas", "national-nurses-week"]);
  });

  it("queues and filters list products; versions only grow when something changed", async () => {
    const rv = await call("viewer", "GET", "/gift-catalog?queue=needs_review");
    expect(rv.body.items.map((x: any) => x.product_id)).toEqual(["5003"]);
    const un = await call("viewer", "GET", "/gift-catalog?queue=unclassified");
    expect(un.body.items.map((x: any) => x.product_id)).toEqual(["5003"]);
    const occ = await call("viewer", "GET", "/gift-catalog?occasion=christmas");
    expect(occ.body.items.length).toBe(2);
    const v = (await feed("/gift-classification/v1/versions")).body.current;
    expect(await commitVersion(["5001", "5002", "5003"], "test", "no-op")).toBeNull();
    expect((await feed("/gift-classification/v1/versions")).body.current).toBe(v);
    const detail = await call("viewer", "GET", "/gift-catalog/products/5001");
    expect(detail.body.variants.every((x: any) => x.sku_duplicate)).toBe(true);
    expect(detail.body.canEdit).toBe(false);
  });

  it("an incomplete catalog read changes nothing and removes nothing", async () => {
    _setStorefrontFetcherForTests(async () => { throw new Error("network down"); });
    const r = await runGiftCatalog("test");
    expect(r.outcome).not.toBe("succeeded");
    expect((await q("select count(*)::int n from gift_catalog_products where removed_at is not null"))[0].n).toBe(0);
    const saved = await saveCatalog([], false);
    expect(saved.removed).toBe(0);
  });

  it("a failed classification is retried next run and recorded, not applied", async () => {
    installFakes();
    _setClassifierTransportForTests(async () => { throw new Error("Classifier returned HTTP 529."); });
    await q("update gift_catalog_products set rerun_requested_at = now() where product_id = '5002'");
    const r = await runGiftCatalog("test", { skipRead: true });
    expect(r.failed).toBe(1);
    expect((await pendingProducts(10)).map((x) => x.product_id)).toEqual(["5002"]);
    expect((await q("select value from gift_class_fields where product_id = '5002' and field = 'product_format'"))[0].value).toBe("watering_can");
  });

  it("classification waits until every collection's membership has been read once", async () => {
    installFakes();
    await q("insert into gift_catalog_collections (collection_id, handle, title) values ('88', 'new-coll', 'New collection')");
    await q("update gift_catalog_products set rerun_requested_at = now() where product_id = '5001'");
    calls = 0;
    const held = await runGiftCatalog("test", { skipRead: true });
    expect(calls).toBe(0);
    expect(held.classified).toBe(0);
    await q("update gift_catalog_collections set read_at = now() where collection_id = '88'");
    const r = await runGiftCatalog("test", { skipRead: true });
    expect(r.classified).toBeGreaterThan(0);
  });

  // ---------------------------------------------------------------- release blockers 1-3 (storage and feed)
  it("blocker 1: a personalized variant in review reaches the feed as unknown with its review flag", async () => {
    installFakes();
    const cat = [...catalog, raw(5004, "Demo Echeveria", [{ id: 50041, title: "Plain Pot", sku: "EC-1" }, { id: 50042, title: "Personalized Pot", sku: "EC-2" }], "<p>A demo plant.</p>")];
    installFakes(cat);
    _setClassifierTransportForTests(async (body: any) => {
      const product = JSON.parse(body.messages[0].content).product;
      const input = product.title === "Demo Echeveria" ? { product: { personalization: f("none", ["Plain Pot"]), revenue_group: f("standard_gift", ["Demo Echeveria"]) } } : aiFor(product.title);
      return { content: [{ type: "tool_use", name: "record_classification", input }] };
    });
    await runGiftCatalog("test");
    const fd = await feed("/gift-classification/v1/variants");
    const v = fd.body.variants.find((x: any) => x.variant_id === "50042");
    expect(v.effective.personalization).toBeNull();
    expect(v.effective.needs_review).toBe(true);
    expect(fd.body.variants.find((x: any) => x.variant_id === "50041").effective.personalization).toBe("none");
  });

  it("blocker 2: an automatic update waits for a correction in progress and never replaces the lock", async () => {
    const p = (await loadProduct("5003"))!;
    const client = await getPool().connect();
    try {
      await client.query("begin");
      await client.query("select product_id from gift_catalog_products where product_id = '5003' for update");
      await client.query(`insert into gift_class_fields (target_type, target_id, product_id, field, value, status, locked, updated_by)
                          values ('product','5003','5003','product_format','"gift_box"','manual',true,'editor')
                          on conflict (target_type, target_id, field) do update set value = excluded.value, status = 'manual', locked = true`);
      let done = false;
      const auto = applyAutomatic("5003", p.content_hash, { product: { product_format: f("planter", ["Pot"], 0.99) } }, "gc-test", 0.8).then((r) => { done = true; return r; });
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false);                                   // blocked behind the correction
      await client.query("commit");
      await auto;
    } finally { client.release(); }
    expect((await q("select value, status, locked from gift_class_fields where target_id = '5003' and field = 'product_format'"))[0])
      .toMatchObject({ value: "gift_box", status: "manual", locked: true });
  });

  it("blocker 2: answers for changed content or after a re-run request are refused and write nothing", async () => {
    const before = await q("select count(*)::int n from gift_class_runs where product_id = '5002'");
    await expect(applyAutomatic("5002", "0".repeat(32), { product: { product_format: f("planter", ["Watering Can"]) } }, "gc-test", 0.8)).rejects.toBeInstanceOf(StaleAnswerError);
    const p = (await loadProduct("5002"))!;
    const askedAt = new Date(Date.now() - 60_000);
    await q("update gift_catalog_products set rerun_requested_at = now() where product_id = '5002'");
    await expect(applyAutomatic("5002", p.content_hash, { product: { product_format: f("planter", ["Watering Can"]) } }, "gc-test", 0.8, askedAt)).rejects.toBeInstanceOf(StaleAnswerError);
    expect(await q("select count(*)::int n from gift_class_runs where product_id = '5002'")).toEqual(before);
    expect((await q("select value from gift_class_fields where target_id = '5002' and field = 'product_format'"))[0].value).toBe("watering_can");
  });

  it("blocker 3: old versions keep their own SKU, titles and SKU uniqueness after SKU changes and new duplicates", async () => {
    installFakes();
    await runGiftCatalog("test");                                  // settle current state
    const v0 = (await feed("/gift-classification/v1/versions")).body.current;
    const at = async (ver: number, id: string) => (await feed(`/gift-classification/v1/variants?version=${ver}`)).body.variants.find((x: any) => x.variant_id === id);
    expect(await at(v0, "50021")).toMatchObject({ sku: "WC-1", sku_unique: true, product_title: "Housewarming Watering Can" });
    // The watering can's SKU changes, and a new product reuses another product's SKU.
    const next = [...catalog.map((p) => p.id === 5002 ? { ...p, title: "Housewarming Watering Can (Renamed)", variants: p.variants.map((v: any) => ({ ...v, sku: "WC-2" })) } : p),
      raw(5005, "Demo Mini Pot", [{ id: 50051, title: "Default Title", sku: "CP-1" }])];
    installFakes(next);
    await runGiftCatalog("test");
    const v1 = (await feed("/gift-classification/v1/versions")).body.current;
    expect(v1).toBeGreaterThan(v0);
    expect(await at(v1, "50021")).toMatchObject({ sku: "WC-2", sku_unique: true, product_title: "Housewarming Watering Can (Renamed)" });
    expect(await at(v1, "50031")).toMatchObject({ sku: "CP-1", sku_unique: false });     // now shared with the new product
    // The earlier version is unchanged.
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
    // Another correction commits (on its own connection) after Bulk Apply's first read, before it takes the locks.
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
    // Previewing again shows the correction, and that token applies.
    const pv2 = await call("editor", "POST", "/gift-catalog/bulk/preview", body);
    expect(pv2.body.plan.find((x: any) => x.product_id === "5002").next).toEqual(["friend", "new_homeowner"]);
    const ap2 = await call("editor", "POST", "/gift-catalog/bulk/apply", { ...body, token: pv2.body.token });
    expect(ap2.status).toBe(200);
    expect((await q("select value from gift_class_fields where target_id = '5002' and field = 'recipients'"))[0].value).toEqual(["friend", "new_homeowner"]);
  });
});
