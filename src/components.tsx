import { Fragment, useState } from "react";
import { fmt, ChangeText, range, BUSINESS_NAMES, PLATFORM_NAMES, money, when } from "./lib";
import type { Unit } from "../shared/metrics";
import { COMPARISON_LABELS } from "../shared/dates";

type Src = { label: string; updatedAt: string | null };
type Cov = { periods: { start: string; end: string }[]; gaps: { start: string; end: string }[]; complete: boolean };
const ranges = (ps: { start: string; end: string }[]) => ps.length > 5 ? `${ps.slice(0, 4).map(range).join(", ")} and ${ps.length - 4} more` : ps.map(range).join(", ");
/** The periods advertising figures actually include, and the days not reported. Spend and CPA/ROAS can differ. */
export function AdCoverage({ c }: { c?: { spend: Cov; purchases: Cov | null } }) {
  if (!c) return null;
  const same = !!c.purchases && JSON.stringify(c.purchases) === JSON.stringify(c.spend);
  const line = (label: string, x: Cov) => <div className="asof" title="The periods these figures include">
    {label}: {x.periods.length ? ranges(x.periods) : "none reported"}{x.gaps.length ? <> · <b>not reported: {ranges(x.gaps)}</b></> : null}</div>;
  return <>{line(same ? "Spend, CPA and ROAS" : "Spend", c.spend)}{c.purchases && !same && line("CPA and ROAS", c.purchases)}</>;
}
/** Total ad spend and revenue ÷ ad spend as the EOS scorecard reports them, with the periods included. */
export function ScorecardAdTotals({ t }: { t: any }) {
  if (!t) return null;
  return <div className="card flat">
    <div className="grid g2">
      <div className="metric"><div className="k">Total ad spend</div><div className={`v ${t.spend.state !== "value" ? "na" : ""}`}>{fmt(t.spend, "currency")}</div></div>
      <div className="metric"><div className="k">ROAS (revenue ÷ ad spend)</div>
        <div className={`v ${t.roas.state !== "value" ? "na" : ""}`} title={t.roas.note ?? ""}>{fmt(t.roas, "multiple")}</div>
        <div className="asof">All revenue{t.revenue.value !== null ? ` (${fmt(t.revenue, "currency")})` : ""} divided by ad spend, as in the scorecard; not ad-attributed sales.</div></div>
    </div>
    <SourceLine sources={[t.source]} />
    <AdCoverage c={{ spend: t.coverage, purchases: null }} />
  </div>;
}
/** Where figures from another app or sheet come from, the dates they are for, and when that source last sent data. */
export function SourceLine({ sources, period, what = "Figures for" }: { sources?: (Src | null)[] | null; period?: { start: string; end: string } | null; what?: string }) {
  const list = (sources ?? []).filter(Boolean) as Src[];
  if (!list.length && !period) return null;
  return <div className="source-line">
    {list.length > 0 && <>From {list.map((s) => s.label).join(" and ")}</>}
    {period && <>{list.length ? " · " : ""}{what} {range(period)}</>}
    {list.some((s) => s.updatedAt) && <> · last updated {list.filter((s) => s.updatedAt).map((s) => when(s.updatedAt)).join(", ")}</>}
  </div>;
}

export function MetricTile({ m }: { m: any }) {
  const cov = m.coverage;
  const tz = m.timezone ? ` (${tzShort(m.timezone)})` : "";
  const reason = m.value.state !== "missing" ? ""
    : m.latest?.earlier ? "no figure has been received for these dates yet."
    : m.latest?.granularity === "week" ? "this source reports by week, and a week is never split into days."
    : (m.value.note || (cov?.status === "unsupported" ? cov.reason : ""));
  return (
    <div className="metric">
      <div className="k">{m.label}</div>
      <div className={`v ${m.value.state !== "value" ? "na" : ""}`} title={m.value.note ?? ""}>{fmt({ ...m.value, flag: undefined }, m.unit)}</div>
      {m.covered && <div className="asof" title="The dates this figure actually covers">Data: {range(m.covered)}{tz}</div>}
      {m.sources?.length > 0 && <div className="asof" title={m.sources.map((s: any) => `${s.label}: last updated ${s.updatedAt ? when(s.updatedAt) : "unknown"}`).join("\n")}>From {m.sources.map((s: any) => s.label).join(" and ")}</div>}
      {m.value.flag && <span className="chip warn">{m.value.flag}</span>}
      {m.latest && (
        <div className="latest">
          Latest reported: <b>{fmt(m.latest.value, m.unit)}</b> for <b>{range(m.latest.period)}</b>{m.latest.granularity === "week" ? " (week)" : ""}.
          {m.latest.earlier ? <> Not counted in this period: it is before the selected dates.</>
            : m.latest.outside?.length ? <> Not counted in this period: it includes {m.latest.outside.map((o: any) => range(o)).join(" and ")}.</> : null}
        </div>
      )}
      {m.value.state !== "value" && m.value.note && m.value.state !== "missing" && m.value.note !== cov?.note && <div className="sub">{m.value.note}</div>}
      {reason && <div className="sub">Unavailable for this period: {reason}</div>}
      {m.priorRange && <div className="d"><ChangeText c={m.change} unit={m.unit} /> <span className="sub">vs {range(m.priorRange)}</span></div>}
      {m.others?.map((o: any) => o.priorRange && o.change && <div key={o.kind} className="d"><ChangeText c={o.change} unit={m.unit} /> <span className="sub">vs {range(o.priorRange)}</span></div>)}
      {cov?.status === "gaps" && <div className="sub bad">{cov.note}</div>}
      {m.partialNote && <div className="sub">{m.partialNote}</div>}
    </div>
  );
}
const tzShort = (tz: string) => (tz === "America/Los_Angeles" ? "Pacific" : tz);

export function BusinessPanel({ b }: { b: any }) {
  const anyData = b.metrics.some((m: any) => m.value.state !== "missing" || m.covered);
  return (
    <div className="card">
      <h3>{b.name}</h3>
      {anyData ? <div className="grid g4">{b.metrics.map((m: any) => <MetricTile key={m.key} m={m} />)}</div>
        : <div className="state unavailable">No figures have been reported for this period. Tracking for {b.name} is not connected yet.</div>}
    </div>
  );
}

/** Small, readable line chart. Each point keeps its own period; incomplete points are hollow. */
export function LineChart({ t, height = 150 }: { t: any; height?: number }) {
  const pts = t.points.filter((p: any) => p.value.value !== null);
  const W = 520, H = height, L = 52, R = 10, T = 12, B = 30;
  if (!pts.length) return <div className="state">No data for this metric.</div>;
  const vals = pts.map((p: any) => p.value.value as number);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (lo === hi) { lo -= Math.abs(lo) * 0.1 + 1; hi += Math.abs(hi) * 0.1 + 1; }
  lo = Math.min(lo, 0) < 0 ? lo : Math.max(0, lo - (hi - lo) * 0.15);
  const x = (i: number) => L + (t.points.length === 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (t.points.length - 1));
  const y = (v: number) => T + (H - T - B) * (1 - (v - lo) / (hi - lo));
  const pctDp = hi - lo < 0.002 ? 2 : 1;
  const label = (v: number) => (t.unit === "percent" ? `${(v * 100).toFixed(pctDp)}%` : t.unit === "currency" ? `$${Math.round(v).toLocaleString()}` : t.unit === "multiple" ? `${v.toFixed(1)}x` : Math.round(v).toLocaleString());
  const segs: string[] = []; let cur = "";
  t.points.forEach((p: any, i: number) => { if (p.value.value === null) { if (cur) segs.push(cur); cur = ""; } else cur += `${cur ? "L" : "M"}${x(i)},${y(p.value.value)}`; });
  if (cur) segs.push(cur);
  const short = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${t.label} trend`}>
      {[0, 0.5, 1].map((f) => { const v = lo + (hi - lo) * f; return <g key={f}><line className="grid-l" x1={L} x2={W - R} y1={y(v)} y2={y(v)} /><text x={L - 6} y={y(v) + 3} textAnchor="end">{label(v)}</text></g>; })}
      {segs.map((d, i) => <path key={i} className="line" d={d} />)}
      {t.points.map((p: any, i: number) => p.value.value === null ? null : (
        <circle key={i} className={`pt ${p.value.state !== "value" ? "incomplete" : ""}`} cx={x(i)} cy={y(p.value.value)} r={3.5}>
          <title>{`${range(p)}: ${fmt(p.value, t.unit as Unit)}`}</title>
        </circle>))}
      {t.points.map((p: any, i: number) => (i % Math.ceil(t.points.length / 6) === 0 || i === t.points.length - 1) &&
        <text key={`l${i}`} x={x(i)} y={H - 10} textAnchor="middle">{short(p.end)}</text>)}
    </svg>
  );
}

export function TrendPanel({ trends, initial }: { trends: any[]; initial: string[] }) {
  const keyOf = (t: any) => `${t.business}:${t.key}`;
  const [sel, setSel] = useState<string[]>(initial.filter((k) => trends.some((t) => keyOf(t) === k)));
  const [open, setOpen] = useState(false);
  if (!trends.length) return <div className="state">No trend data yet.</div>;
  const shown = trends.filter((t) => sel.includes(keyOf(t)));
  return (
    <div>
      <div className="grid g2">
        {shown.map((t) => (
          <div className="card flat" key={keyOf(t)}>
            <div className="row"><b>{BUSINESS_NAMES[t.business]} · {t.label}</b><span className="spacer" />
              {t.key === "cpa" || t.key === "bot_sessions" ? <span className="chip muted">Lower is better</span> : null}</div>
            <LineChart t={t} />
            <div className="sub">{t.points.length ? `${range({ start: t.points[0].start, end: t.points[t.points.length - 1].end })}, ${t.granularity === "day" ? "7-day blocks from daily data" : `${t.granularity}ly periods as reported`}` : ""}{t.timezone ? `, ${tzShort(t.timezone)} time` : ""}. Hollow points are incomplete.</div>
          </div>))}
      </div>
      <details open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)} style={{ marginTop: 10 }}>
        <summary>Choose metrics ({trends.length} available)</summary>
        <div className="row" style={{ marginTop: 8 }}>
          {trends.map((t) => { const k = keyOf(t), on = sel.includes(k);
            return <button key={k} className={`chip ${on ? "on" : ""}`} aria-pressed={on} onClick={() => setSel(on ? sel.filter((x) => x !== k) : [...sel, k])}>{BUSINESS_NAMES[t.business]} · {t.label}</button>; })}
        </div>
      </details>
    </div>
  );
}

export function AdvertisingBlock({ platforms, showBusiness = true }: { platforms: any[]; showBusiness?: boolean }) {
  if (!platforms.length) return <div className="state">No advertising results with spend for this period.</div>;
  const byBiz = new Map<string, any[]>();
  for (const p of platforms) byBiz.set(p.business, [...(byBiz.get(p.business) ?? []), p]);
  return (
    <div className="grid">
      {[...byBiz].map(([b, ps]) => (
        <div key={b}>
          {showBusiness && <h3 style={{ margin: "6px 0" }}>{BUSINESS_NAMES[b]}</h3>}
          <div className="grid g4" style={{ marginBottom: 10 }}>
            {ps.map((p) => (
              <div key={p.platform} className="metric">
                <div className="k">{PLATFORM_NAMES[p.platform] ?? p.platform}</div>
                <div className="v">{fmt(p.totals.spend, "currency")}</div>
                <div className="sub">CPA {fmt(p.totals.cpa, "currency")} · ROAS {fmt(p.totals.roas, "multiple")}</div>
                <AdCoverage c={p.coverage} />
              </div>))}
          </div>
          {ps.filter((p) => p.spendOnly).length > 0 && (
            <p className="sub" style={{ margin: "0 0 10px" }}>
              {ps.filter((p) => p.spendOnly).map((p) => PLATFORM_NAMES[p.platform] ?? p.platform).join(", ")}: spend only, from the platform's own totals. No campaign results were sent for this period, so there is no campaign list, CPA or ROAS.
            </p>)}
          {ps.filter((p) => !p.spendOnly).map((p) => (
            <details key={p.platform} open={!showBusiness}>
              <summary>{PLATFORM_NAMES[p.platform] ?? p.platform}: {p.campaigns.length} campaign{p.campaigns.length === 1 ? "" : "s"}</summary>
              {p.reportedPeriods?.length > 1 && <p className="sub" style={{ margin: "4px 0 0" }}>Added up from weekly results: {p.reportedPeriods.map((r: any) => range(r)).join(", ")}. Budget/day is the latest reported.</p>}
              <div className="table-wrap" style={{ margin: "8px 0 12px" }}>
                <table>
                  <thead><tr><th>Campaign name</th><th>Status</th><th className="n">Budget/day</th><th className="n">Cost</th><th className="n">CPA</th><th className="n">ROAS</th></tr></thead>
                  <tbody>{p.campaigns.map((c: any) => (
                    <tr key={c.id}><td>{c.name}{c.explicitlyIncluded && <span className="chip warn" style={{ marginLeft: 6 }}>New, shown with zero spend</span>}</td>
                      <td><span className={`chip ${c.status === "Active" ? "" : "muted"}`}>{c.status}</span><div className="sub">as of {when(c.statusObservedAt)}</div></td>
                      <td className="n">{fmt(c.dailyBudget, "currency")}{c.dailyBudget?.note && <div className="sub">{c.dailyBudget.note}</div>}</td>
                      <td className="n">{fmt(c.spend, "currency")}</td><td className="n">{fmt(c.cpa, "currency")}</td><td className="n">{fmt(c.roas, "multiple")}</td></tr>))}
                  </tbody>
                </table>
              </div>
              <div className="sub" style={{ marginBottom: 10 }}>Period {range(p.period)}. Acquisition event: purchase. Attribution: {[...new Set(p.campaigns.map((c: any) => c.attribution))].join("; ") || "not stated"}. Zero-spend campaigns are hidden unless included in Settings; zero spend does not mean inactive.</div>
            </details>))}
        </div>))}
    </div>
  );
}

export function PromotionList({ items, onOpen }: { items: any[]; onOpen?: (id: string) => void }) {
  if (!items.length) return <div className="state">None.</div>;
  return (
    <div className="table-wrap"><table>
      <thead><tr><th>Promotion</th><th>Dates</th><th>Offer / code</th><th>Execution</th><th className="n">Prep tasks</th></tr></thead>
      <tbody>{items.map((p) => (
        <tr key={p.id} className={onOpen ? "clickable" : ""} onClick={() => onOpen?.(p.id)}>
          <td><b>{p.title}</b>{p.review_state === "needs_review" && <span className="chip warn" style={{ marginLeft: 6 }}>Needs review</span>}{p.missing_from_source_since && <span className="chip bad" style={{ marginLeft: 6 }}>Not in spreadsheet</span>}</td>
          <td>{p.start_date ? range({ start: p.start_date, end: p.end_date }) : <span className="na">Date not recognised</span>}</td>
          <td>{p.offer ?? ""}{p.code && <div className="mono">{p.code}</div>}</td>
          <td><span className={`chip ${p.execution_status === "launched" ? "" : p.execution_status === "cancelled" ? "bad" : "muted"}`}>{p.execution_status}</span>{p.owner && <div className="sub">{p.owner}</div>}</td>
          <td className="n">{p.task_count ? `${p.task_done}/${p.task_count}` : "None"}</td>
        </tr>))}</tbody>
    </table></div>
  );
}

export function WorkBlock({ work }: { work: any }) {
  const T = ({ items, empty }: { items: any[]; empty: string }) => items.length
    ? <ul className="list">{items.slice(0, 8).map((t: any) => <li key={`${t.id}${t.due_date}`}><b>{t.title}</b>{t.source === "tracker" && <span className="chip muted" style={{ marginLeft: 6 }}>Task Tracker</span>}<div className="sub">{BUSINESS_NAMES[t.business_id]}{t.owner ? ` · ${t.owner}` : ""}{t.due_date ? ` · due ${t.due_date}` : ""}</div></li>)}</ul>
    : <div className="sub">{empty}</div>;
  return (
    <>{work.trackerSource && <SourceLine sources={[work.trackerSource]} what="" />}
    <div className="grid g4">
      <div className="card flat"><h3>In progress</h3><T items={work.inProgress} empty="Nothing in progress." /></div>
      <div className="card flat"><h3>Due in 7 days</h3>{work.windows && <div className="sub">{range(work.windows.dueSoon)}</div>}{work.overdue.length > 0 && <div className="chip bad">{work.overdue.length} overdue</div>}<T items={work.dueSoon} empty="No deadlines this week." /></div>
      <div className="card flat"><h3>Waiting</h3><T items={work.waiting} empty="Nothing waiting." /></div>
      <div className="card flat"><h3>Recently completed</h3>{work.windows && <div className="sub">{range(work.windows.recentlyCompleted)}</div>}<T items={work.recentlyCompleted} empty="No completed tasks in the last 14 days." />
        {work.activities.length > 0 && <><h3 style={{ marginTop: 10 }}>Activities</h3><ActivityList items={work.activities.slice(0, 6)} /></>}</div>
    </div></>
  );
}

export function ActivityList({ items }: { items: any[] }) {
  return <ul className="list">{items.map((a: any, i: number) => (
    <li key={i}><b>{a.name}</b>{a.count !== null && a.count !== undefined && <span>: {a.count} {a.count_unit}</span>}
      <div className="sub">{range({ start: a.period_start, end: a.period_end })}{a.prorated && <> · {a.prorated.days_inside} of its {a.prorated.days_total} days in this period, so {a.count} of {a.prorated.full_count} counted</>}{a.link && <> · <a href={a.link} target="_blank" rel="noreferrer">link</a></>}</div></li>))}</ul>;
}

export function ProductsBlock({ p, onVendor }: { p: any; onVendor?: (id: string) => void }) {
  if (!p || !p.products.length) return <div className="state">No product results for this period.</div>;
  const PT = ({ rows, value }: { rows: any[]; value: (r: any) => string }) => rows.length
    ? <ul className="list">{rows.slice(0, 6).map((r: any) => <li key={r.product_id}>{r.url ? <a href={r.url} target="_blank" rel="noreferrer">{r.title}</a> : <b>{r.title}</b>}<span className="spacer" /> <span style={{ float: "right" }}>{value(r)}</span><div className="sub">{r.vendor}</div></li>)}</ul>
    : <div className="sub">None.</div>;
  return (
    <div>
      {p.exact === false && p.nearestNote && <div className="state warn" style={{ marginBottom: 8 }}>{p.nearestNote}</div>}
      <SourceLine sources={[p.salesSource]} period={p.period} what="Sales report for" />
      <div className="sub" style={{ marginBottom: 8 }}>{p.scopeLabel}. Of {p.costCoverage.products} products, {p.costCoverage.missingCost} have no cost (no gross profit shown, never zero) and {p.costCoverage.partialCost} have partial costs (profit labelled incomplete). Profit leaders rank complete figures only.</div>
      <div className="grid g4">
        <div className="card flat"><h3>Revenue leaders</h3><PT rows={p.revenueLeaders} value={(r) => money(r.revenue)} /></div>
        <div className="card flat"><h3>Profit leaders</h3><PT rows={p.profitLeaders} value={(r) => fmt(r.grossProfit, "currency")} /></div>
        <div className="card flat"><h3>Growing</h3><PT rows={p.growing} value={(r) => `+${money(r.change.absolute)}`} /></div>
        <div className="card flat"><h3>Declining</h3><PT rows={p.declining} value={(r) => `-${money(Math.abs(r.change.absolute))}${r.dropped ? " (no sales now)" : ""}`} /></div>
      </div>
      <h3 style={{ margin: "14px 0 6px" }}>Vendor performance</h3>
      <VendorTable vendors={p.vendors.slice(0, 8)} onVendor={onVendor} profit={p.vendorProfit} />
    </div>
  );
}

export function VendorTable({ vendors, onVendor, profit }: { vendors: any[]; onVendor?: (id: string) => void;
  profit?: { covered: boolean; note: string; datesNote?: string | null; scopeNote?: string | null; range?: { start: string; end: string }; salesRange?: { start: string; end: string };
    salesSource?: Src | null; profitSource?: Src | null } }) {
  // Each column group names its own dates, so sales from another report are never read as the selected dates.
  const sales = profit?.salesRange ?? profit?.range, gp = profit?.range;
  const differ = !!sales && !!gp && (sales.start !== gp.start || sales.end !== gp.end);
  return (
    <div className="table-wrap">
      {profit?.datesNote && <div className="state warn" style={{ margin: "0 0 6px" }}>{profit.datesNote}</div>}
      {profit && !profit.covered && profit.note && <div className="sub" style={{ margin: "0 0 6px" }}>Gross profit and margin: {profit.note}</div>}
      {profit?.scopeNote && <div className="sub" style={{ margin: "0 0 6px" }}>{profit.scopeNote}</div>}
      <table>
      <thead>
        {sales && gp && <tr className="period-row"><th />
          <th className="n" colSpan={3}>Sales{profit?.salesSource ? ` (${profit.salesSource.label})` : ""} · {range(sales)}{differ ? " (nearest saved report)" : ""}</th>
          <th className="n" colSpan={2}>Profit{profit?.profitSource ? ` (${profit.profitSource.label})` : ""} · {range(gp)}</th>
          <th className="n" colSpan={2}>Change{differ ? ` · ${range(sales)}` : ""}</th></tr>}
        <tr><th>Vendor</th><th className="n">Revenue</th><th className="n">Orders</th><th className="n">Units</th><th className="n">Gross profit</th><th className="n">Margin</th><th className="n">Abs change</th><th className="n">% change</th></tr></thead>
      <tbody>{vendors.map((v) => (
        <tr key={v.id ?? v.name} className={onVendor && v.id ? "clickable" : ""} onClick={() => v.id && onVendor?.(v.id)}>
          <td><b>{v.name}</b>
            {v.profitSource === "gross_profit"
              ? <div className="sub">Profit: Gross Profit app, product GP before shipping{v.grossProfit?.state === "incomplete" && v.grossProfit.note ? ` · ${v.grossProfit.note}` : ""}</div>
              : profit?.covered && v.profitNote ? <div className="sub">{v.profitNote}</div>
              : v.missingCostProducts > 0 && <div className="sub">{v.missingCostProducts} product(s) with missing or partial cost</div>}
            {v.droppedProducts > 0 && <div className="sub">{v.droppedProducts} product(s) with no sales this period</div>}</td>
          <td className="n">{fmt(v.revenue, "currency")}</td><td className="n">{fmt(v.orders, "count")}</td><td className="n">{fmt(v.units, "count")}</td>
          <td className="n">{fmt(v.grossProfit, "currency")}</td><td className="n">{fmt(v.margin, "percent")}</td>
          <td className={`n ${v.change.sentiment}`}>{v.change.absolute === null ? "No comparison" : `${v.change.absolute >= 0 ? "+" : "-"}${money(Math.abs(v.change.absolute))}`}</td>
          <td className={`n ${v.change.sentiment}`}>{v.change.percent === null ? (v.change.label === "new" ? "New" : "N/A") : `${v.change.percent >= 0 ? "+" : ""}${v.change.percent.toFixed(1)}%`}</td>
        </tr>))}</tbody>
    </table>
    {(profit?.salesSource || profit?.profitSource) && <div className="source-line">
      {profit?.salesSource && <>Sales from {profit.salesSource.label}{profit.salesSource.updatedAt ? `, last updated ${when(profit.salesSource.updatedAt)}` : ""}. </>}
      {profit?.profitSource && <>Profit from {profit.profitSource.label}{profit.profitSource.updatedAt ? `, last updated ${when(profit.profitSource.updatedAt)}` : ""}.</>}
    </div>}</div>
  );
}

export function PeriodBar({ start, end, compare, onChange, note }: { start: string; end: string; compare: string; onChange: (s: string, e: string, c: string) => void; note?: string }) {
  const [s, setS] = useState(start), [e, setE] = useState(end);
  return (
    <div className="toolbar">
      <label>From <input type="date" value={s} onChange={(x) => setS(x.target.value)} /></label>
      <label>To <input type="date" value={e} onChange={(x) => setE(x.target.value)} /></label>
      <label>Compare <select value={compare} onChange={(x) => onChange(s, e, x.target.value)}>
        {Object.entries(COMPARISON_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}<option value="none">No comparison</option>
      </select></label>
      <button className="btn small" onClick={() => onChange(s, e, compare)} disabled={!s || !e || e < s}>Apply</button>
      {note && <span className="sub">{note}</span>}
    </div>
  );
}

/** One vendor's drawer: sales from the sales report, gross profit and margin from Gross Profit, each with its own source and dates. */
export function VendorDetail({ v }: { v: any }) {
  const vend = v.vendors[0];
  return (<>
          <h2>{vend?.name ?? "Vendor"}</h2><p className="sub">{v.scopeLabel}. Sales {range(v.period)}{v.exact === false ? " (nearest saved report)" : ""}.</p>
          <SourceLine sources={[v.salesSource]} />
          {v.vendorProfit?.datesNote && <div className="state warn" style={{ marginBottom: 8 }}>{v.vendorProfit.datesNote}</div>}
          {v.vendorProfit && !v.vendorProfit.covered && v.vendorProfit.note && <div className="sub" style={{ marginBottom: 8 }}>Gross profit and margin: {v.vendorProfit.note}</div>}
          {vend && <div className="grid g3" style={{ marginBottom: 12 }}>
            <div className="metric"><div className="k">Revenue</div><div className="v">{fmt(vend.revenue, "currency")}</div>
              <div className="asof">{v.salesSource ? `From ${v.salesSource.label} · ` : ""}{range(v.period)}</div></div>
            <div className="metric"><div className="k">Gross profit</div><div className="v">{fmt(vend.grossProfit, "currency")}</div>
              <div className="asof">{v.vendorProfit?.profitSource ? `From ${v.vendorProfit.profitSource.label} · ` : ""}{v.vendorProfit?.range ? range(v.vendorProfit.range) : ""}</div></div>
            <div className="metric"><div className="k">Margin</div><div className="v">{fmt(vend.margin, "percent")}</div>
              <div className="asof">{v.vendorProfit?.profitSource ? `From ${v.vendorProfit.profitSource.label} · ` : ""}{v.vendorProfit?.range ? range(v.vendorProfit.range) : ""}</div></div></div>}
          <div className="table-wrap"><table><thead>
            <tr className="period-row"><th colSpan={2} /><th className="n" colSpan={2}>Sales{v.salesSource ? ` (${v.salesSource.label})` : ""} · {range(v.period)}</th>
              <th className="n" colSpan={2}>Profit from{v.salesSource ? ` ${v.salesSource.label}` : " the sales report's"} product costs · {range(v.period)}</th><th className="n">Change</th></tr>
            <tr><th>Product</th><th>Category</th><th className="n">Revenue</th><th className="n">Units</th><th className="n">Gross profit</th><th className="n">Margin</th><th className="n">Change</th></tr></thead>
            <tbody>{v.products.map((r: any) => <tr key={r.product_id}><td>{r.title}</td><td>{r.category}</td><td className="n">{money(r.revenue)}</td><td className="n">{r.units}</td>
              <td className="n">{fmt(r.grossProfit, "currency")}</td><td className="n">{fmt(r.margin, "percent")}</td><td className={`n ${r.change.sentiment}`}>{r.isNew ? "New" : r.change.absolute === null ? "N/A" : `${r.change.absolute >= 0 ? "+" : "-"}${money(Math.abs(r.change.absolute))}`}</td></tr>)}</tbody></table></div>
  </>);
}

// ---------- Item types (product categories): share of revenue, details, CSV report ----------
const SLICE_COLORS = ["#1f6f5c", "#d08c34", "#5b7fbf", "#b4547a", "#7a9b3a", "#8a63b8", "#3e9fb1", "#c4673d", "#6b7f78", "#a8a23a"];
const OTHER_COLOR = "#b9c2be";
const known = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
/** Revenue the product had in the comparison period, from its change; null when there is no comparison data. */
const priorRevenue = (p: any): number | null => !known(p.revenue) || !known(p.change?.absolute) ? null : p.revenue - p.change.absolute;
/** A summed figure: the known part, how many parts were missing, and its state (never a missing part counted as zero). */
type Sum = { value: number | null; missing: number; state: "value" | "incomplete" | "missing" };
const sumOf = (vals: unknown[]): Sum => {
  const k = vals.filter(known), missing = vals.length - k.length;
  return { value: k.length ? k.reduce((a, b) => a + b, 0) : null, missing, state: !k.length && vals.length ? "missing" : missing ? "incomplete" : "value" };
};
/**
 * Products grouped by item type (category), largest first; products without one are "Uncategorized".
 * Missing figures stay missing: a total with some missing parts is incomplete, one with no known part is missing.
 * Revenue keeps its sign (refunds can make a type negative); shares are of the net known total.
 */
export function itemTypeGroups(products: any[]) {
  const by = new Map<string, any[]>();
  for (const p of products) { const name = p.category || "Uncategorized"; by.set(name, [...(by.get(name) ?? []), p]); }
  const groups = [...by].map(([name, ps]) => {
    const revenue = sumOf(ps.map((p) => p.revenue)), units = sumOf(ps.map((p) => p.units)), orders = sumOf(ps.map((p) => p.orders));
    // The comparison total needs every product's earlier revenue (a new product had none).
    const priors = ps.map((p) => (p.isNew ? 0 : priorRevenue(p)));
    const prior = priors.every(known) ? (priors as number[]).reduce((a, b) => a + b, 0) : null;
    return { name, revenue, units, orders, prior, products: [...ps].sort((a, b) => (known(b.revenue) ? b.revenue : -Infinity) - (known(a.revenue) ? a.revenue : -Infinity)) };
  });
  const total = sumOf(groups.flatMap((g) => g.products.map((p: any) => p.revenue)));
  const hasNegative = groups.some((g) => (g.revenue.value ?? 0) < 0) || products.some((p) => known(p.revenue) && p.revenue < 0);
  const shareOf = (v: number | null) => (v === null || !total.value || total.value <= 0 ? null : v / total.value);
  return { total, hasNegative,
    groups: groups.sort((a, b) => (b.revenue.value ?? -Infinity) - (a.revenue.value ?? -Infinity) || a.name.localeCompare(b.name))
      .map((g) => ({ ...g, share: shareOf(g.revenue.value) })) };
}
const pct = (v: number | null) => v === null ? "—" : `${(v * 100).toFixed(v !== 0 && Math.abs(v) < 0.001 ? 2 : 1)}%`;
const signedMoney = (v: number) => `${v < 0 ? "-" : ""}${money(Math.abs(v))}`;
const sumText = (s: Sum, f: (v: number) => string) => s.state === "missing" ? "Missing" : s.state === "incomplete" ? `${f(s.value!)} (incomplete)` : f(s.value!);
const sumTitle = (s: Sum, what: string) => s.missing ? `${s.missing} product${s.missing === 1 ? "" : "s"} with ${what} missing` : undefined;
const changeText = (cur: number | null, prior: number | null) => cur === null || prior === null ? "No comparison" : prior === 0 ? (cur !== 0 ? "New" : "No change")
  : `${cur - prior >= 0 ? "+" : "-"}${money(Math.abs(cur - prior))} (${cur - prior >= 0 ? "+" : ""}${(((cur - prior) / Math.abs(prior)) * 100).toFixed(0)}%)`;
const colorOf = (name: string, i: number) => (name === "Uncategorized" ? OTHER_COLOR : SLICE_COLORS[i % SLICE_COLORS.length]);

function Pie({ groups }: { groups: { name: string; share: number | null; revenue: Sum }[] }) {
  const R = 80, r = 46, C = 90;
  let a = -Math.PI / 2;
  const slices = groups.map((g, i) => ({ ...g, i })).filter((g) => (g.share ?? 0) > 0);
  if (!slices.length) return null;
  return <svg className="pie" viewBox="0 0 180 180" role="img" aria-label="Share of revenue by item type" width={180} height={180}>
    {slices.length === 1 ? <circle cx={C} cy={C} r={(R + r) / 2} fill="none" stroke={colorOf(slices[0].name, slices[0].i)} strokeWidth={R - r}><title>{`${slices[0].name}: 100%`}</title></circle>
      : slices.map((g) => {
        const a2 = a + g.share! * 2 * Math.PI, big = a2 - a > Math.PI ? 1 : 0;
        const p = (ang: number, rad: number) => `${C + rad * Math.cos(ang)},${C + rad * Math.sin(ang)}`;
        const d = `M${p(a, R)} A${R},${R} 0 ${big} 1 ${p(a2, R)} L${p(a2, r)} A${r},${r} 0 ${big} 0 ${p(a, r)} Z`;
        a = a2;
        return <path key={g.name} d={d} fill={colorOf(g.name, g.i)} stroke="var(--panel, #fff)" strokeWidth={1}><title>{`${g.name}: ${pct(g.share)} (${money(g.revenue.value!)})`}</title></path>;
      })}
  </svg>;
}

/** Signed horizontal bars, used instead of the pie when refunds make some revenue negative (a pie can't show those). */
function SignedBars({ groups }: { groups: { name: string; revenue: Sum }[] }) {
  const rows = groups.map((g, i) => ({ ...g, i })).filter((g) => g.revenue.value !== null);
  const max = Math.max(...rows.map((g) => Math.abs(g.revenue.value!)), 1);
  const W = 180, mid = W / 2, rowH = 16, H = rows.length * rowH + 4;
  return <svg className="signed-bars" viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label="Net revenue by item type, including refunds (bars, because negative values can't be shown as pie slices)">
    <line x1={mid} x2={mid} y1={0} y2={H} stroke="var(--line)" />
    {rows.map((g, k) => { const w = (Math.abs(g.revenue.value!) / max) * (mid - 2), neg = g.revenue.value! < 0;
      return <rect key={g.name} x={neg ? mid - w : mid} y={2 + k * rowH} width={Math.max(w, 1)} height={rowH - 4} fill={neg ? "var(--bad)" : colorOf(g.name, g.i)}>
        <title>{`${g.name}: ${signedMoney(g.revenue.value!)}`}</title></rect>; })}
  </svg>;
}

/** Share of revenue by item type with a chart; each type opens to the products in it. */
export function ItemTypes({ products, hasComparison }: { products: any[]; hasComparison: boolean }) {
  const { total, groups, hasNegative } = itemTypeGroups(products);
  const [open, setOpen] = useState<string | null>(null);
  if (!groups.length) return <div className="state">No products.</div>;
  return <div className="item-types">
    <div className="item-types-chart">
      {hasNegative ? <><SignedBars groups={groups} /><div className="sub">Net revenue by type, refunds included. Shown as bars: a pie can't show negative values.</div></> : <Pie groups={groups} />}
      <div className="sub" title={sumTitle(total, "revenue")}>Total {sumText(total, signedMoney)}</div>
      {total.state === "incomplete" && <div className="sub">Shares use known revenue only.</div>}
    </div>
    <div className="table-wrap"><table>
      <thead><tr><th>Item type</th><th className="n">{hasNegative ? "Share of net revenue" : "Share"}</th><th className="n">Revenue</th><th className="n">Units</th><th className="n">Products</th>{hasComparison && <th className="n">Change</th>}</tr></thead>
      <tbody>{groups.map((g, i) => <Fragment key={g.name}>
        <tr className="clickable" onClick={() => setOpen(open === g.name ? null : g.name)} aria-expanded={open === g.name}>
          <td><span className="swatch" style={{ background: colorOf(g.name, i) }} /> {open === g.name ? "▾" : "▸"} {g.name}</td>
          <td className="n">{pct(g.share)}</td>
          <td className={`n ${(g.revenue.value ?? 0) < 0 ? "bad" : ""}`} title={sumTitle(g.revenue, "revenue")}>{sumText(g.revenue, signedMoney)}</td>
          <td className="n" title={sumTitle(g.units, "units")}>{sumText(g.units, String)}</td>
          <td className="n">{g.products.filter((p: any) => !p.dropped).length}</td>{hasComparison && <td className="n">{changeText(g.revenue.state === "value" ? g.revenue.value : null, g.prior)}</td>}
        </tr>
        {open === g.name && g.products.map((p: any) => <tr key={`${g.name}-${p.product_id}`} className="sub-row">
          <td style={{ paddingLeft: 32 }}>{p.url ? <a href={p.url} target="_blank" rel="noreferrer">{p.title}</a> : p.title}</td>
          <td className="n">{known(p.revenue) && g.revenue.value ? pct(p.revenue / g.revenue.value) : "—"}<span className="sub"> of type</span></td>
          <td className={`n ${known(p.revenue) && p.revenue < 0 ? "bad" : ""}`}>{known(p.revenue) ? signedMoney(p.revenue) : "Missing"}</td><td className="n">{known(p.units) ? p.units : "Missing"}</td><td className="n" />
          {hasComparison && <td className="n">{p.dropped ? "No sales this period" : p.isNew ? "New" : changeText(known(p.revenue) ? p.revenue : null, priorRevenue(p))}</td>}
        </tr>)}
      </Fragment>)}</tbody>
    </table></div>
  </div>;
}

/** A CSV cell. Text bound for a spreadsheet that starts like a formula (= + - @, tab, CR) is prefixed with ' so it stays text. */
const csvCell = (v: unknown, text = false) => {
  let s = v === null || v === undefined ? "" : String(v);
  if (text && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const num2 = (v: number | null | undefined) => !known(v) ? "" : (Math.round(v * 100) / 100).toFixed(2);
const CSV_HEAD = ["report_generated_at", "business", "period_start", "period_end", "comparison_start", "comparison_end", "row_type", "item_type", "rank",
  "product", "listing_url", "revenue", "share_of_total_pct", "share_of_item_type_pct", "units", "orders", "previous_revenue", "change", "change_pct", "trend", "best_seller", "data_note"];
/** Columns that hold free text (titles, names, links): protected against formula interpretation. Numbers are left as numbers. */
const CSV_TEXT = new Set(["business", "item_type", "product", "listing_url", "trend", "best_seller", "data_note"]);
/** CSV report of a Sales view: one row per item type, then one per product, with dates, shares, ranks and trend. Missing figures stay blank and are named in data_note. */
export function salesCsv(d: any, business: string, generatedAt = new Date().toISOString()) {
  const { total, groups } = itemTypeGroups(d.products);
  const base = [generatedAt, business, d.period?.start, d.period?.end, d.comparison?.start ?? "", d.comparison?.end ?? ""];
  const trend = (cur: number | null, prior: number | null, p?: any) => p?.dropped ? "No sales this period" : p?.isNew ? "New"
    : cur === null || prior === null ? "No comparison" : prior === 0 && cur !== 0 ? "New" : cur > prior ? "Growing" : cur < prior ? "Declining" : "Steady";
  const noteOf = (parts: [Sum | unknown, string][]) => parts.map(([v, what]) => {
    if (v && typeof v === "object" && "state" in (v as Sum)) { const s = v as Sum; return s.state === "missing" ? `${what} missing` : s.state === "incomplete" ? `${what} incomplete (${s.missing} missing)` : ""; }
    return known(v) ? "" : `${what} missing`;
  }).filter(Boolean).join("; ");
  const pctOf = (v: number | null, of: number | null) => v === null || !of || of <= 0 ? "" : num2((v / of) * 100);
  // Within a type the signed share stays meaningful while the type's net is not zero (a refund-only type: each refund's part).
  const pctOfType = (v: number | null, of: number | null) => v === null || !of ? "" : num2((v / of) * 100);
  const rows: unknown[][] = [];
  groups.forEach((g, i) => {
    const cur = g.revenue.state === "value" ? g.revenue.value : null;
    rows.push([...base, "item_type", g.name, i + 1, "", "", num2(g.revenue.value), pctOf(g.revenue.value, total.value), g.revenue.value === null ? "" : "100.00",
      g.units.value ?? "", g.orders.value ?? "", num2(g.prior), cur === null || g.prior === null ? "" : num2(cur - g.prior),
      cur === null || !g.prior ? "" : num2(((cur - g.prior) / Math.abs(g.prior)) * 100), trend(cur, g.prior), "",
      noteOf([[g.revenue, "revenue"], [g.units, "units"], [g.orders, "orders"]])]);
  });
  const ranked = [...d.products].sort((a, b) => (known(b.revenue) ? b.revenue : -Infinity) - (known(a.revenue) ? a.revenue : -Infinity));
  let rank = 0;
  for (const p of ranked) {
    const g = groups.find((x) => x.name === (p.category || "Uncategorized"))!;
    const cur = known(p.revenue) ? p.revenue : null;
    const prior = p.isNew ? 0 : priorRevenue(p);
    const r = !p.dropped && cur !== null ? ++rank : "";
    rows.push([...base, "product", g.name, r, p.title, p.url ?? "", num2(cur), pctOf(cur, total.value), pctOfType(cur, g.revenue.value),
      known(p.units) ? p.units : "", known(p.orders) ? p.orders : "", num2(prior), cur === null || prior === null ? "" : num2(cur - prior),
      cur === null || !prior ? "" : num2(((cur - prior) / Math.abs(prior)) * 100), trend(cur, prior, p),
      typeof r === "number" && r <= 10 && cur !== null && cur > 0 ? "Top 10" : "", noteOf([[p.revenue, "revenue"], [p.units, "units"], [p.orders, "orders"]])]);
  }
  return [CSV_HEAD, ...rows].map((row) => row.map((v, i) => csvCell(v, CSV_TEXT.has(CSV_HEAD[i]))).join(",")).join("\r\n") + "\r\n";
}
export function downloadSalesCsv(d: any, business: string) {
  const blob = new Blob(["﻿" + salesCsv(d, business)], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = `${business}-sales-${d.period.start}_${d.period.end}.csv`;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
