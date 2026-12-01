// Gift Catalog (Marketing Planning → Gift Catalog). Products are classified automatically; this page shows what was
// applied, why (quoted evidence), what needs review, and lets the catalog editor correct, lock, unlock and bulk edit.
// The server decides who may edit (catalog editor email only); everyone else sees the same page read-only.
import { useState } from "react";
import { api, useApi, Async, useHashQuery, when, Drawer } from "../lib";
import { FIELDS, FIELD_LABELS, LIST_FIELDS, REVIEW_STATUS, valueLabel, type FieldKey } from "../../shared/giftVocabulary";

const FULFILMENT: [string, string][] = [["min_quantity", "Minimum quantity"], ["processing_days", "Processing days"], ["personalization_lead_days", "Personalization lead days"], ["shipping", "Shipping (verified)"]];
const VOCAB_KEY: Partial<Record<FieldKey, string>> = { product_format: "product_format", accessory_subtype: "accessory_subtype", personalization: "personalization",
  plant_included: "plant_included", sales_format: "sales_format", revenue_group: "revenue_group", recipients: "recipients" };
const STATUS_CLASS: Record<string, string> = { auto: "ok", manual: "info", needs_review: "warn", unspecified: "muted" };

function occasionNames(vocab: any) { return new Map<string, string>((vocab?.occasions ?? []).map((o: any) => [o.id, o.name])); }
const show = (field: string, v: unknown, names: Map<string, string>) =>
  FULFILMENT.some(([k]) => k === field) ? (v === null || v === undefined ? "—" : String(v)) : valueLabel(field as FieldKey, v, names);

export function GiftCatalog() {
  const [q, setQ] = useHashQuery();
  const keys = ["q", "queue", "revenue_group", "format", "occasion", "recipient", "personalization", "plant", "page"] as const;
  const params = new URLSearchParams(keys.flatMap((k) => (q.get(k) ? [[k, q.get(k)!]] : [])) as [string, string][]).toString();
  const s = useApi<any>(`/gift-catalog${params ? `?${params}` : ""}`, [params]);
  const [open, setOpen] = useState<string | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [msg, setMsg] = useState<string | null>(null);
  return <Async s={s}>{(d) => {
    const names = occasionNames(d.vocabulary);
    const v = d.vocabulary;
    const toggle = (id: string) => setSel((x) => { const n = new Set(x); n.has(id) ? n.delete(id) : n.add(id); return n; });
    return <div className="gift-catalog">
      <div className="toolbar">
        <b>Gift Catalog</b>
        <input type="search" placeholder="Search title or product id" defaultValue={q.get("q") ?? ""} aria-label="Search products"
          onKeyDown={(e) => { if (e.key === "Enter") setQ({ q: (e.target as HTMLInputElement).value || null, page: null }); }} />
        <Select label="Queue" value={q.get("queue")} onChange={(x) => setQ({ queue: x, page: null })}
          options={[["needs_review", `Needs review · ${d.counts.needs_review}`], ["conflict", `Conflicts · ${d.counts.conflict}`], ["unclassified", "Unclassified revenue"], ["pending", `Not yet classified · ${d.counts.pending}`], ["locked", "Corrected and locked"]]} />
        <Select label="Revenue group" value={q.get("revenue_group")} onChange={(x) => setQ({ revenue_group: x, page: null })} options={Object.entries(v.revenue_group)} />
        <Select label="Format" value={q.get("format")} onChange={(x) => setQ({ format: x, page: null })} options={Object.entries(v.product_format)} />
        <Select label="Occasion" value={q.get("occasion")} onChange={(x) => setQ({ occasion: x, page: null })} options={v.occasions.map((o: any) => [o.id, o.name])} />
        <Select label="Recipient" value={q.get("recipient")} onChange={(x) => setQ({ recipient: x, page: null })} options={Object.entries(v.recipients)} />
        <Select label="Personalization" value={q.get("personalization")} onChange={(x) => setQ({ personalization: x, page: null })} options={Object.entries(v.personalization)} />
        <Select label="Plant included" value={q.get("plant")} onChange={(x) => setQ({ plant: x, page: null })} options={Object.entries(v.plant_included)} />
      </div>
      <p className="sub">
        {d.counts.products} products · classification version {d.version} · vocabulary v{d.vocabVersion} · classifier {d.classifier.configVersion ?? "not configured"}
        {!d.classifier.keyConfigured && " (no classifier key)"} · last refresh {when(d.lastRefresh?.finished_at ?? d.lastRefresh?.started_at)}
        {d.lastRefresh?.outcome && d.lastRefresh.outcome !== "succeeded" && <span className="warn"> · {d.lastRefresh.outcome}: {d.lastRefresh.error}</span>}
      </p>
      <p className="sub">Classified gift products are a product range, not the buyer's purpose. Unclassified revenue is never guessed and stays visible in reports. Reports keep the version they were run on; recalculating is a separate, explicit step.</p>
      {d.canEdit && <EditorBar d={d} sel={sel} clear={() => setSel(new Set())} names={names} onDone={(m) => { setMsg(m); s.reload(); }} />}
      {msg && <div className="notice" role="status">{msg}</div>}
      <div className="table-wrap"><table>
        <thead><tr>{d.canEdit && <th aria-label="Select" />}<th>Product</th><th>Format</th><th>Revenue group</th><th>Occasions</th><th>Recipients</th><th>Personalization</th><th>Status</th></tr></thead>
        <tbody>{d.items.map((p: any) => {
          const fv = (k: string) => p.fields?.[k];
          const cell = (k: FieldKey) => { const x = fv(k); return x ? <span className={x.status === "needs_review" ? "warn" : ""}>{show(k, x.status === "auto" || x.status === "manual" ? x.value : null, names)}{x.locked ? " 🔒" : ""}</span> : "—"; };
          const rg = fv("revenue_group");
          return <tr key={p.product_id}>
            {d.canEdit && <td><input type="checkbox" aria-label={`Select ${p.title}`} checked={sel.has(p.product_id)} onChange={() => toggle(p.product_id)} /></td>}
            <td className="gc-product">{p.image_url ? <img src={p.image_url} alt="" width={40} height={40} loading="lazy" /> : <span className="gc-noimg" />}
              <div><button className="linklike" onClick={() => setOpen(p.product_id)}>{p.title}</button>
                <div className="sub">{p.variants} variant{p.variants === 1 ? "" : "s"}{p.link && <> · <a href={p.link} target="_blank" rel="noreferrer">store page</a></>}</div></div></td>
            <td>{cell("product_format")}</td>
            <td>{rg && (rg.status === "auto" || rg.status === "manual") ? cell("revenue_group") : <span className="muted">Unclassified</span>}</td>
            <td>{cell("occasions")}</td><td>{cell("recipients")}</td><td>{cell("personalization")}</td>
            <td>{!p.classified_at ? <span className="muted">Not yet classified</span> : p.review_count ? <span className="warn">{p.review_count} to review</span> : <span className="ok">Applied</span>}</td>
          </tr>;
        })}{!d.items.length && <tr><td colSpan={8} className="state">No products match.</td></tr>}</tbody>
      </table></div>
      <div className="toolbar">
        <span className="sub">{d.total} match · page {d.page + 1} of {Math.max(1, Math.ceil(d.total / d.pageSize))}</span>
        <button className="btn small" disabled={d.page === 0} onClick={() => setQ({ page: String(d.page - 1) })}>Previous</button>
        <button className="btn small" disabled={(d.page + 1) * d.pageSize >= d.total} onClick={() => setQ({ page: String(d.page + 1) })}>Next</button>
      </div>
      {open && <ProductDrawer id={open} names={names} vocab={v} onClose={() => { setOpen(null); s.reload(); }} />}
    </div>;
  }}</Async>;
}

function Select({ label, value, onChange, options }: { label: string; value: string | null; onChange: (v: string | null) => void; options: [string, string][] }) {
  return <label>{label} <select value={value ?? ""} onChange={(e) => onChange(e.target.value || null)}><option value="">All</option>{options.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>;
}

/** Value picker for one field, from the shared vocabulary only. */
function ValueInput({ field, value, onChange, vocab }: { field: string; value: any; onChange: (v: any) => void; vocab: any }) {
  if (field === "occasions" || field === "recipients") {
    const opts: [string, string][] = field === "occasions" ? vocab.occasions.map((o: any) => [o.id, o.name]) : Object.entries(vocab.recipients);
    const cur: string[] = Array.isArray(value) ? value : [];
    return <select multiple size={6} value={cur} aria-label={field} onChange={(e) => onChange([...e.target.selectedOptions].map((o) => o.value))}>{opts.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>;
  }
  if (["pack_size", "min_quantity", "processing_days", "personalization_lead_days"].includes(field))
    return <input type="number" min={0} value={value ?? ""} aria-label={field} onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))} />;
  if (field === "shipping") return <input value={value ?? ""} maxLength={200} aria-label={field} onChange={(e) => onChange(e.target.value || null)} />;
  const key = VOCAB_KEY[field as FieldKey];
  const opts = key ? Object.entries(vocab[key] as Record<string, string>) : [];
  return <select value={value ?? ""} aria-label={field} onChange={(e) => onChange(e.target.value || null)}><option value="">Not specified</option>{opts.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>;
}

function EditorBar({ d, sel, clear, names, onDone }: { d: any; sel: Set<string>; clear: () => void; names: Map<string, string>; onDone: (m: string) => void }) {
  const [field, setField] = useState<string>("revenue_group");
  const [mode, setMode] = useState<"set" | "add" | "remove">("set");
  const [value, setValue] = useState<any>(null);
  const [preview, setPreview] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const body = { product_ids: [...sel], field, mode, value };
  const run = async (f: () => Promise<any>) => { setErr(null); try { await f(); } catch (e: any) { setErr(e.message); } };
  return <div className="card gc-editor">
    <div className="toolbar">
      <b>{sel.size} selected</b>
      <label>Field <select value={field} onChange={(e) => { setField(e.target.value); setValue(null); setMode("set"); setPreview(null); }}>
        {[...FIELDS.map((f) => [f, FIELD_LABELS[f]]), ...FULFILMENT].map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
      {LIST_FIELDS.includes(field as FieldKey) && <label>Change <select value={mode} onChange={(e) => { setMode(e.target.value as any); setPreview(null); }}>
        <option value="set">Replace with</option><option value="add">Add</option><option value="remove">Remove</option></select></label>}
      <ValueInput field={field} value={value} onChange={(x) => { setValue(x); setPreview(null); }} vocab={d.vocabulary} />
      <button className="btn small" disabled={!sel.size} onClick={() => run(async () => setPreview(await api("/gift-catalog/bulk/preview", { method: "POST", json: body })))}>Preview</button>
      <button className="btn small" disabled={!sel.size} onClick={() => run(async () => { const r = await api("/gift-catalog/rerun", { method: "POST", json: { product_ids: [...sel] } }); onDone(`Re-run requested for ${r.requested} product(s). Locked fields stay.`); clear(); })}>Re-run classifier</button>
      <button className="btn small" onClick={() => run(async () => { const r = await api("/gift-catalog/refresh", { method: "POST" }); onDone(r.outcome === "queued" ? "Refresh started." : r.outcome === "already_running" ? "A refresh is already running." : r.error); })}>Refresh now</button>
    </div>
    {err && <div className="state error" role="alert">{err}</div>}
    {preview && <div>
      <p className="sub">Preview: {preview.plan.filter((x: any) => x.changes).length} of {preview.plan.length} change. Each becomes a correction and is locked.</p>
      <div className="table-wrap"><table><thead><tr><th>Product</th><th>Now</th><th>Status</th><th>After</th></tr></thead>
        <tbody>{preview.plan.map((x: any) => <tr key={x.product_id}><td>{x.title}</td><td>{show(field, x.current, names)}{x.locked ? " 🔒" : ""}</td>
          <td>{(REVIEW_STATUS as any)[x.status] ?? x.status}</td><td>{x.changes ? show(field, x.next, names) : "No change"}</td></tr>)}</tbody></table></div>
      <button className="btn small primary" onClick={() => run(async () => { const r = await api("/gift-catalog/bulk/apply", { method: "POST", json: { ...body, token: preview.token } });
        setPreview(null); clear(); onDone(`Applied to ${r.products} product(s)${r.version ? `; classification version ${r.version}` : ""}.`); })}>Apply</button>
    </div>}
  </div>;
}

function ProductDrawer({ id, names, vocab, onClose }: { id: string; names: Map<string, string>; vocab: any; onClose: () => void }) {
  const s = useApi<any>(`/gift-catalog/products/${id}`);
  const [edit, setEdit] = useState<{ t: "product" | "variant"; id: string; field: string; value: any } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const act = async (f: () => Promise<any>) => { setErr(null); try { await f(); setEdit(null); s.reload(); } catch (e: any) { setErr(e.message); } };
  return <Drawer onClose={onClose}><Async s={s}>{(d) => {
    const fieldRow = (t: "product" | "variant", tid: string, field: string, label: string) => {
      const r = d.fields.find((x: any) => x.target_type === t && x.target_id === tid && x.field === field);
      if (t === "variant" && !r && !(edit && edit.t === t && edit.id === tid && edit.field === field)) return null;
      const editing = edit && edit.t === t && edit.id === tid && edit.field === field;
      return <tr key={`${t}${tid}${field}`}>
        <td>{label}</td>
        <td>{editing ? <ValueInput field={field} value={edit!.value} onChange={(v) => setEdit({ ...edit!, value: v })} vocab={vocab} /> : show(field, r?.value ?? null, names)}</td>
        <td><span className={STATUS_CLASS[r?.status ?? "unspecified"]}>{(REVIEW_STATUS as any)[r?.status ?? "unspecified"]}</span>{r?.locked ? " 🔒" : ""}</td>
        <td className="gc-evidence">{r?.evidence?.map((e: any, i: number) => <div key={i}><i>{e.source}:</i> “{e.text}”</div>)}{r?.reason && <div className="sub">{r.reason}</div>}</td>
        {d.canEdit && <td>{editing ? <>
            <button className="btn small primary" onClick={() => act(() => api("/gift-catalog/corrections", { method: "POST", json: { items: [{ target_type: t, target_id: tid, field, value: edit!.value }] } }))}>Save and lock</button>
            <button className="btn small" onClick={() => setEdit(null)}>Cancel</button></>
          : <>
            <button className="btn small" onClick={() => setEdit({ t, id: tid, field, value: r?.value ?? null })}>Correct</button>
            {r && r.status !== "unspecified" && <button className="btn small" onClick={() => act(() => api("/gift-catalog/lock", { method: "POST", json: { target_type: t, target_id: tid, field, locked: !r.locked } }))}>{r.locked ? "Unlock" : "Lock"}</button>}
          </>}</td>}
      </tr>;
    };
    const p = d.product;
    return <div className="gc-detail">
      <div className="gc-head">{p.image_url && <img src={p.image_url} alt="" width={72} height={72} />}<div>
        <h2>{p.title}</h2>
        <div className="sub">Product {p.product_id}{p.link && <> · <a href={p.link} target="_blank" rel="noreferrer">store page</a></>} · version {d.version} · last read {when(p.last_seen_at)}
          {p.removed_at && <span className="warn"> · no longer in the store</span>}</div>
        <div className="sub">Collections: {p.collections.map((c: any) => c.title).join(", ") || "none"}</div>
      </div></div>
      {err && <div className="state error" role="alert">{err}</div>}
      <h3>Product classification</h3>
      <div className="table-wrap"><table><thead><tr><th>Field</th><th>Value</th><th>Status</th><th>Evidence and reason</th>{d.canEdit && <th />}</tr></thead>
        <tbody>{FIELDS.map((f) => fieldRow("product", p.product_id, f, FIELD_LABELS[f]))}{FULFILMENT.map(([f, l]) => fieldRow("product", p.product_id, f, l))}</tbody></table></div>
      <h3>Variants</h3>
      {d.variants.filter((v: any) => !v.removed_at).map((v: any) => {
        const eff = d.effective.find((e: any) => e.variant_id === v.variant_id)?.effective;
        return <div key={v.variant_id} className="gc-variant">
          <div><b>{v.title}</b> <span className="sub">variant {v.variant_id}{v.sku && <> · SKU {v.sku}</>}</span>
            {v.sku_duplicate && <span className="warn"> · SKU shared with another variant: reports match this variant by id only</span>}</div>
          {eff && <div className="sub">In reports: {eff.revenue_group === "unclassified" ? "Unclassified" : valueLabel("revenue_group", eff.revenue_group)} · plant {valueLabel("plant_included", eff.plant_included)}
            {eff.pack_size ? ` · pack of ${eff.pack_size}` : ""}{eff.needs_review ? " · has fields to review" : ""}</div>}
          <table><tbody>{["personalization", "plant_included", "sales_format", "pack_size", "revenue_group"].map((f) => fieldRow("variant", v.variant_id, f, `${FIELD_LABELS[f as FieldKey]} (override)`))}</tbody></table>
          {d.canEdit && <select aria-label="Add a variant override" value="" onChange={(e) => e.target.value && setEdit({ t: "variant", id: v.variant_id, field: e.target.value, value: null })}>
            <option value="">Add override…</option>{["personalization", "plant_included", "sales_format", "pack_size", "revenue_group", ...FULFILMENT.map(([k]) => k)].map((k) => <option key={k} value={k}>{FIELD_LABELS[k as FieldKey] ?? k}</option>)}</select>}
        </div>;
      })}
      <h3>History</h3>
      <ul className="gc-audit">{d.audit.map((a: any, i: number) => <li key={i}><span className="sub">{when(a.at)} · {a.actor} · {a.action}</span>{" "}
        {a.field && <>{FIELD_LABELS[a.field as FieldKey] ?? a.field}{a.variant_id ? ` (variant ${a.variant_id})` : ""}: {show(a.field, a.old_value, names)} → {show(a.field, a.new_value, names)}</>}
        {a.note && <span className="sub"> — {a.note}</span>}</li>)}</ul>
      <p className="sub">Classifier runs: {d.runs.map((r: any) => `${when(r.ran_at)} ${r.outcome} (${r.classifier_version})`).join("; ") || "none yet"}</p>
    </div>;
  }}</Async></Drawer>;
}
