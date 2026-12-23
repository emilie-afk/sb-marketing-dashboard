import { useState } from "react";
import { useApi, Async, Tabs, range, BUSINESS_NAMES, api, fmt, when, Section, money } from "../lib";
import { MetricTile, AdvertisingBlock, PromotionList, ActivityList, VendorTable, ItemTypes } from "../components";
import { Upload } from "./Tasks";
import { ProductTable } from "./Business";

export function ReportsPage({ role }: { role: string }) {
  const id = location.hash.replace(/^#\/?/, "").split("/")[1];
  const [kind, setKind] = useState("weekly");
  const [business, setBusiness] = useState("");
  const s = useApi<any>(`/reports?kind=${kind}${business ? `&business=${business}` : ""}`, [kind, business]);
  if (id) return <ReportView id={id} role={role} />;
  return (
    <div>
      <Tabs tabs={[["weekly", "Weekly"], ["monthly", "Monthly"]]} value={kind} onChange={setKind} />
      <div className="toolbar"><label>Business <select value={business} onChange={(e) => setBusiness(e.target.value)}><option value="">Any</option><option value="all">All businesses</option>
        {Object.entries(BUSINESS_NAMES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label></div>
      {kind === "weekly" && <AutoWeekly role={role} />}
      {role !== "viewer" && <NewReport kind={kind} onDone={(rid) => (location.hash = `#/reports/${rid}`)} />}
      <Async s={s}>{(rows) => rows.length ? <div className="table-wrap" style={{ marginTop: 12 }}><table>
        <thead><tr><th>Report</th><th>Business</th><th>Period</th><th>Revisions</th></tr></thead>
        <tbody>{rows.map((r: any) => <tr key={r.id} className="clickable" onClick={() => (location.hash = `#/reports/${r.id}`)}><td><b>{r.title}</b>{r.origin === "automatic" && <span className="chip" style={{ marginLeft: 6 }}>Automatic</span>}</td><td>{r.business_id ? BUSINESS_NAMES[r.business_id] : "All businesses"}</td>
          <td>{range({ start: r.period_start, end: r.period_end })}</td><td>{(r.revisions ?? []).map((v: any) => <span key={v.revision} className={`chip ${v.state === "published" ? "" : "muted"}`} style={{ marginRight: 4 }}>r{v.revision} {v.state}</span>)}</td></tr>)}</tbody>
      </table></div> : <div className="state" style={{ marginTop: 12 }}>No {kind} reports yet.</div>}</Async>
    </div>
  );
}

/** The automatic weekly report: compiled by the dashboard once the week's weekly figures are in (from the Tuesday after the week). */
function AutoWeekly({ role }: { role: string }) {
  const s = useApi<any>("/reports/automation", []);
  const [msg, setMsg] = useState("");
  const check = async (force: boolean) => {
    if (force && !confirm("Compile the due week now, even though some weekly figures are still missing? They will show as Missing in the report.")) return;
    try { const r = await api("/reports/automation/check", { method: "POST", json: { force } }); setMsg(r.outcome === "already_running" ? "A check is already running." : "Check queued. Reload in a minute."); }
    catch (e: any) { setMsg(e.message); }
  };
  return <Async s={s}>{(d) => <div className="card flat" style={{ marginTop: 12 }}>
    <div className="toolbar" style={{ margin: 0 }}><b>Automatic weekly report</b>{!d.enabled && <span className="chip warn">Off</span>}<span className="spacer" />
      {role !== "viewer" && d.enabled && <><button className="btn small" onClick={() => check(false)}>Check now</button>
        {d.missing.length > 0 && <button className="btn small" onClick={() => check(true)}>Compile with missing figures</button>}</>}</div>
    <div className="sub" style={{ marginTop: 6 }}>
      Due week {d.due.label}: {d.missing.length ? <>waiting for {d.missing.join(", ")}.</> : <>weekly figures are in.</>}{" "}
      Last check {d.state?.last_checked_at ? when(d.state.last_checked_at) : "never"}{d.state?.last_outcome ? ` (${d.state.last_outcome})` : ""}.
      {d.latest && <> Latest: <a href={`#/reports/${d.latest.id}`}>{d.latest.title}</a>, revision {d.latest.revision}{d.latest.completeness && !d.latest.completeness.complete ? " (compiled with missing figures)" : ""}; Command Center: {d.latest.delivery === "delivered" ? `delivered ${when(d.latest.delivered_at)}` : d.latest.delivery === "not_configured" ? "delivery not configured" : d.latest.delivery ?? "not sent"}{d.latest.delivery_error ? ` (${d.latest.delivery_error})` : ""}.</>}
      {d.state?.last_error && <span className="bad"> {d.state.last_error}</span>}
    </div>
    {msg && <div className="sub">{msg}</div>}
  </div>}</Async>;
}

function NewReport({ kind, onDone }: { kind: string; onDone: (id: string) => void }) {
  const [err, setErr] = useState("");
  return <details><summary>Create a {kind} report</summary>
    <form className="toolbar" style={{ marginTop: 8 }} onSubmit={async (e) => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.currentTarget)) as any;
      try { const r = await api("/reports", { method: "POST", json: { kind, business_id: f.business || null, period_start: f.start, period_end: f.end } }); onDone(r.id); } catch (x: any) { setErr(x.message); } }}>
      <label>Business <select name="business"><option value="">All businesses</option>{Object.entries(BUSINESS_NAMES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
      <label>From <input type="date" name="start" required /></label><label>To <input type="date" name="end" required /></label>
      <button className="btn small primary">Create draft</button>{err && <span className="bad">{err}</span>}
      <span className="sub">The draft freezes the saved figures for this period. Publish it when ready.</span>
    </form></details>;
}

function ReportView({ id, role }: { id: string; role: string }) {
  const [rev, setRev] = useState<number | null>(null);
  const s = useApi<any>(`/reports/${id}${rev ? `?revision=${rev}` : ""}`, [id, rev]);
  const act = async (fn: () => Promise<any>) => { try { await fn(); s.reload(); } catch (e: any) { alert(e.message); } };
  return <Async s={s}>{(d) => { const v = d.revision; const c = v?.content; return <div>
    <a href="#/reports">All reports</a>
    <h2 style={{ fontSize: 22, margin: "6px 0" }}>{d.report.title}</h2>
    <div className="toolbar">
      <label>Revision <select value={v?.revision ?? ""} onChange={(e) => setRev(Number(e.target.value))}>{d.revisions.map((x: any) => <option key={x.revision} value={x.revision}>r{x.revision} ({x.state}{x.corrects_revision ? `, corrects r${x.corrects_revision}` : ""})</option>)}</select></label>
      {v && <span className={`chip ${v.state === "published" ? "" : "warn"}`}>{v.state === "published" ? `Published ${when(v.published_at)}` : "Draft"}</span>}
      {v?.correction_note && <span className="sub">Correction: {v.correction_note}</span>}
      {d.report.origin === "automatic" && <span className="chip">Automatic</span>}
      {v?.completeness && !v.completeness.complete && <span className="chip warn" title={v.completeness.missing_weekly_figures.join(", ")}>Compiled with missing figures</span>}
      <span className="spacer" />
      {role !== "viewer" && v?.state === "draft" && <><button className="btn small primary" onClick={() => act(() => api(`/reports/${id}/publish`, { method: "POST" }))}>Publish</button>
        <button className="btn small" onClick={() => act(() => api(`/reports/${id}/draft`, { method: "DELETE" }))}>Discard draft</button></>}
      {role !== "viewer" && v?.state === "published" && <button className="btn small" onClick={() => { const note = prompt("What does the new revision correct?"); if (note) act(() => api(`/reports/${id}/revisions`, { method: "POST", json: { note } })); }}>Create correction revision</button>}
    </div>
    <p className="sub">Figures are frozen in this revision from {v?.source_runs?.length ?? 0} import run(s). Later data or task changes do not alter it; a correction creates a new revision.</p>
    {c && <>
      <Section title="Performance and trends" sub={`${c.period.label}. Changes vs the previous period, the same dates last month and the same dates last year.`}>{c.performance.map((b: any) => <div key={b.business} className="card flat" style={{ marginBottom: 10 }}><h3>{BUSINESS_NAMES[b.business]}</h3><div className="grid g4">{b.metrics.map((m: any) => <MetricTile key={m.key} m={m} />)}</div></div>)}</Section>
      {c.channels && <Section title="Revenue by channel – Succulents Box" sub={c.channels.priorRange ? `Compared with ${range(c.channels.priorRange)}.` : undefined}><ChannelTable ch={c.channels} /></Section>}
      {c.funnel && <Section title="US website funnel" sub="Shopify, US sessions, humans and bots."><div className="grid g4">{c.funnel.map((m: any) => <MetricTile key={m.key} m={m} />)}</div></Section>}
      <Section title="Advertising"><AdvertisingBlock platforms={c.advertising} /></Section>
      {c.products && <ProductSections title="Products – Succulents Box" p={c.products} kind="Categories" />}
      {c.products && c.products.vendors?.length > 0 && <Section title="Vendors – Succulents Box" sub={c.products.scopeLabel}><VendorTable vendors={c.products.vendors} profit={c.products.vendorProfit} /></Section>}
      {c.profitability && <Section title="Profitability – Succulents Box" sub={`Published results from the Gross Profit app, for the ${c.profitability.scopeLabel}. The newest days are often not published yet; each figure shows the dates it covers.`}>
        <div className="grid g4">{c.profitability.metrics.map((m: any) => <MetricTile key={m.key} m={m} />)}</div></Section>}
      {c.p2s_products && <ProductSections title="P2S products" p={c.p2s_products} kind="Item types" />}
      {(c.corporate || c.corporate_gifts) && <Section title="Corporate gifting">
        {c.corporate && <CorporateSnapshot d={c.corporate} />}
        {c.corporate_gifts && <><h3 style={{ margin: "12px 0 6px" }}>Completed this week</h3><div className="sub" style={{ marginBottom: 6 }}>Check-off items completed this week (work owned outside Marketing), each once. Marketing tasks are counted through Task Tracker.</div>
          {c.corporate_gifts.completed.length ? <div className="table-wrap"><table><thead><tr><th>Completed</th><th>Action</th><th>Marketplaces</th><th>Owner</th><th>How</th></tr></thead>
          <tbody>{c.corporate_gifts.completed.map((x: any) => <tr key={x.id}><td>{x.completed_on}</td><td>{x.title}</td><td>{x.marketplaces.join(", ")}</td><td>{x.owner ?? "—"}</td><td>{x.source}{x.kind !== "Check-off" ? ` · ${x.kind}` : ""}</td></tr>)}</tbody></table></div>
          : <div className="state">No check-off items completed in this period.</div>}</>}
      </Section>}
      {c.gift_sales && <GiftSalesBlock g={c.gift_sales} />}
      <Section title="Promotions" sub="Promotions whose dates overlap this period.">
        <PromotionList items={[...c.promotions.current, ...c.promotions.upcoming]} /></Section>
      <Section title="Activities" sub="Activities reported for this period. A week running past the period counts by the share of its days inside it.">{c.activities.length ? <ActivityList items={c.activities} /> : <div className="state">None reported.</div>}</Section>
    </>}
    <Section title="Files" sub="Original images, PDFs, spreadsheets and report packs. Images are attached as files only; they never feed charts.">
      {d.files.length ? <ul className="list">{d.files.map((f: any) => <li key={f.id}><a href={`/api/attachments/${f.id}`} target="_blank" rel="noreferrer">{f.filename}</a> <span className="sub">{f.content_type} · {Math.round(f.size_bytes / 1024)} KB · {f.uploaded_by}</span></li>)}</ul> : <div className="sub">No files.</div>}
      {role !== "viewer" && v?.state === "draft" && <Upload ownerType="report_revision" ownerId={v.id} onDone={s.reload} />}
    </Section>
  </div>; }}</Async>;
}
export { fmt };

function ChannelTable({ ch }: { ch: any }) {
  const n = (v: number | null | undefined) => (v === null || v === undefined ? "Missing" : v.toLocaleString("en-US"));
  return <div className="card flat"><div className="table-wrap"><table>
    <thead><tr><th>Channel</th><th className="n">Revenue</th><th className="n">Orders</th><th className="n">Previous revenue</th><th className="n">Previous orders</th></tr></thead>
    <tbody>
      {ch.tracked.map((r: any) => <tr key={r.scope}><td>{r.label}</td><td className="n">{money(r.revenue)}</td><td className="n">{n(r.orders)}</td><td className="n">{money(r.prior?.revenue)}</td><td className="n">{n(r.prior?.orders)}</td></tr>)}
      <tr><td>Other channels (not itemized)</td><td className="n">{money(ch.otherRevenue)}</td><td className="n"></td><td className="n">{money(ch.priorOtherRevenue)}</td><td className="n"></td></tr>
      <tr><td><b>All channels (reported total)</b></td><td className="n"><b>{money(ch.total.revenue)}</b></td><td className="n"><b>{n(ch.total.orders)}</b></td><td className="n">{money(ch.priorTotal?.revenue)}</td><td className="n">{n(ch.priorTotal?.orders)}</td></tr>
    </tbody></table></div><div className="sub">{ch.note}</div></div>;
}

function ProductSections({ title, p, kind }: { title: string; p: any; kind: string }) {
  if (!p.products?.length) return <Section title={title}><div className="state">No product-level sales saved for this period.</div></Section>;
  return <Section title={title} sub={`${p.scopeLabel}. ${range(p.period)}${p.comparison ? `, compared with ${range(p.comparison)}` : ""}.`}>
    <h3 style={{ margin: "4px 0 6px" }}>{kind}</h3><ItemTypes products={p.products} hasComparison={!!p.comparison} />
    <h3 style={{ margin: "14px 0 6px" }}>Best sellers</h3><ProductTable rows={p.revenueLeaders.slice(0, 10)} />
    <h3 style={{ margin: "14px 0 6px" }}>New products gaining sales</h3><ProductTable rows={p.newGaining} empty="No new products with sales in this period." />
    <div className="grid g2">
      <div><h3 style={{ margin: "14px 0 6px" }}>Growing</h3><ProductTable rows={p.growing} /></div>
      <div><h3 style={{ margin: "14px 0 6px" }}>Declining</h3><ProductTable rows={p.declining} /></div>
    </div>
  </Section>;
}

const SAMPLE_ORDER: [string, string][] = [["requested", "Requested"], ["approved", "Approved"], ["shipped", "Shipped"], ["delivered", "Delivered"], ["cancelled", "Cancelled"]];
/** Corporate Gifting state saved when the revision was made (the app's current status, not a period figure). */
function CorporateSnapshot({ d }: { d: any }) {
  const w = d.workflow;
  return <div className="card flat">
    <p>Sample box signups: {d.sample_signups?.count != null ? <><b>{d.sample_signups.count.toLocaleString("en-US")}</b> all-time</> : "Unavailable"}</p>
    {!w || w.ok === false ? <p>Workflow summary unavailable{w?.reason === "not_configured" ? ": the Corporate Gifting app is not connected." : "."}</p> : <>
      {w.as_of && <div className="sub">Status from the Corporate Gifting app as of {when(w.as_of)}.</div>}
      <p>Sample boxes: {w.sample_progress.tracked === 0 ? "none tracked" : <>{SAMPLE_ORDER.map(([k, l]) => `${l} ${w.sample_progress.by_status[k] ?? 0}`).join(" · ")} <span className="sub">({w.sample_progress.tracked} tracked)</span></>}</p>
      <p>Follow-ups: <b>{w.follow_ups.open}</b> open · <b>{w.follow_ups.overdue}</b> overdue</p>
      {w.recent?.length > 0 && <><div className="sub">Recent decisions and blockers (last 30 days)</div>
        <ul>{w.recent.map((r: any, i: number) => <li key={i}><b>{r.kind === "blocker" ? "Blocker" : "Decision"}:</b> {r.title}{r.supplier ? ` (${r.supplier})` : ""} <span className="sub">{String(r.at).slice(0, 10)}{r.kind === "blocker" && r.status !== "open" ? " · resolved" : ""}</span></li>)}</ul></>}
    </>}
  </div>;
}

/** Gift products and rule-identified corporate orders (Shopify order lines, classified by the Gift Catalog). Saved with the revision. */
export function GiftSalesBlock({ g }: { g: any }) {
  const units = (x: any) => `${x.net_units} net (${x.units_ordered} ordered, ${x.units_reversed} reversed)`;
  const sub = <>Shopify order lines on the day each sale, return or edit happened (store time, USD), Sellbrite and Faire left out as in the Website revenue. Part of total revenue, never added to it.{g.last_update ? ` Collected ${when(g.last_update)}.` : ""}</>;
  return <Section title="Gift products and corporate orders – Succulents Box" sub={sub}>
    {g.exceptions?.length > 0 && <div className="notice"><b>Exceptions</b><ul className="list">{g.exceptions.map((e: any, i: number) => <li key={i}>{e.source} · {e.label}</li>)}</ul></div>}
    {g.status === "missing" || g.status === "unavailable" ? <div className="state">{g.note}</div> : <>
      {g.notes?.map((n: string, i: number) => <p key={i} className="sub">{n}</p>)}
      <h3 style={{ margin: "8px 0 6px" }}>Product sales by revenue group</h3>
      <div className="table-wrap"><table><thead><tr><th>Revenue group</th><th>Net product revenue</th><th>Units</th></tr></thead>
        <tbody>{g.groups.map((r: any) => <tr key={r.group}><td>{r.label}{r.gift ? "" : <span className="sub"> (not a gift group)</span>}</td><td>{money(r.net)}</td><td>{units(r)}</td></tr>)}</tbody></table></div>
      <p className="sub">Classified: {money(g.coverage.classified_net)} of {money(g.coverage.product_net)} product revenue{g.coverage.share !== null ? ` (${(g.coverage.share * 100).toFixed(1)}%)` : ""}. {g.coverage.note ?? ""}
        {g.unclassified.length > 0 && <> Unclassified: {g.unclassified.map((u: any) => `${u.label} ${money(u.net)}`).join("; ")}.</>}
        {g.excluded.service_lines.net !== 0 && <> Service lines (not products) {money(g.excluded.service_lines.net)} left out.</>}
        {g.classification && <> {g.classification.label}.</>}</p>
      {g.top_products.length > 0 && <><h3 style={{ margin: "12px 0 6px" }}>Top gift products</h3>
        <div className="table-wrap"><table><thead><tr><th>Product</th><th>Group</th><th>Net product revenue</th><th>Units</th></tr></thead>
          <tbody>{g.top_products.map((p: any) => <tr key={p.variant_id}><td>{p.title ?? `Variant ${p.variant_id}`}</td><td>{p.group.replace("_gift", "").replace(/^./, (x: string) => x.toUpperCase())}</td><td>{money(p.net)}</td><td>{units(p)}</td></tr>)}</tbody></table></div></>}
      <h3 style={{ margin: "12px 0 6px" }}>Corporate orders (identified by rule)</h3>
      <div className="sub" style={{ marginBottom: 6 }}>Counted only from verified corporate marketplace channels{g.rules?.length ? ` (${g.rules.map((r: any) => `${r.label}${r.verified ? "" : ": awaiting verification"}`).join(", ")})` : ""}. Buying a corporate gift product does not make an order corporate. Each order is counted once, in the period of its first sale.</div>
      <div className="table-wrap"><table><tbody>
        <tr><td>Corporate orders</td><td>{g.corporate.orders}{g.corporate.by_rule.length > 1 ? ` (${g.corporate.by_rule.map((r: any) => `${r.label} ${r.orders}`).join(", ")})` : ""}</td></tr>
        <tr><td>Gift-product revenue in those orders</td><td>{money(g.corporate.gift_product_net)} · {g.corporate.gift_units.net_units} net units</td></tr>
        <tr><td>Whole-order total (all products, shipping {money(g.corporate.order_shipping)}, taxes {money(g.corporate.order_taxes)})</td><td>{money(g.corporate.order_total)}</td></tr>
      </tbody></table></div>
      {g.corporate.pending_verification.length > 0 && <p className="sub">Not counted until the channel's own order list has been reconciled with Shopify: {g.corporate.pending_verification.map((p: any) => `${p.label} ${p.orders} order(s), ${money(p.product_net)} product revenue`).join("; ")}.</p>}
    </>}
    {g.missing_days?.length > 0 && <p className="sub">Missing days (not counted as zero): {g.missing_days.join(", ")}.</p>}
  </Section>;
}
