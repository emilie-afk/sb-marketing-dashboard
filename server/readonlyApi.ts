// Read-only API for the management dashboard's server (contract v1; core in server/readonly-api.mjs).
//
//   GET /api/readonly/v1[/datasets/:name[/:id]]   Authorization: Bearer <READONLY_API_TOKEN>
//
// Its own credential only: never a Google session, an automation token, a pull-check token or a feed secret, and it
// reaches no other route. It reuses this app's own query functions (businessHeadline, advertising, promotionList,
// sourceStatus) and GET route handlers (tasks, reports) as a viewer, so figures match the pages, and it writes
// nothing: no imports, pulls, syncs, plan changes or task deliveries.
//
// Data ownership (see the private integration guide): this app OWNS the weekly-report figures it stores (revenue,
// orders, AOV, conversion, ad spend, Perksradar counts), ad campaign performance, promotions, its own tasks and its
// saved reports. Figures it only COPIES from other apps are not served here: Gross Profit (profit, costs, margin),
// Product Revenue Breakdown (products/vendors), Corporate Gifting (corporate revenue) and Task Tracker task copies.
// Read those from the owning apps' own read-only APIs. One exception: a SAVED REPORT is this app's own frozen record,
// so its product lists and corporate gifting summary are served as the report shows them, reduced to sales figures
// (product, category, revenue, units, orders, change) and task/status lines: never vendors, costs, profit or margin.
import type { Router as RouterT } from "./router";
import { Router } from "./router";
import type { Session } from "./auth";
import { HttpError } from "./http";
import { withReadonlyScope, ReadonlyAbandoned } from "./db";
import { registerWork } from "./routes/work";
import { registerReports } from "./routes/reports";
import { businessHeadline, advertising, promotionList, sourceStatus, defaultRange } from "./routes/dashboard";
import { OPERATIONS_TZ, todayIn } from "../shared/dates";
import { createReadonlyApi, ApiError, invalid, notFound, unavailable, paginate, type Ctx } from "./readonly-api.mjs";

export const READONLY_APP = { id: "sb-marketing-dashboard", name: "Marketing Dashboard", url: "https://sb-marketing-dashboard.netlify.app/",
  notes: ["Only figures this app owns are served; copies of Gross Profit, Product Revenue Breakdown, Corporate Gifting and Task Tracker data are not.",
    "Metric periods are business dates; the weekly report week runs Saturday to Friday."] };
const BUSINESS = { values: ["sb", "p2s", "perksradar"] };
const COMPARE = { values: ["previous_period", "same_dates_last_month", "same_dates_last_year", "none"] };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A viewer that is not a person: the lowest role, used only to run GET handlers. */
const READER: Session = Object.freeze({ sub: "readonly-integration", email: "", role: "viewer" }) as Session;

let router: RouterT | null = null;
// ── Saved-report sections that summarise other apps' data: reduced to what the report shows, nothing financial ──
const productRow = (p: any) => ({ title: p.title ?? null, category: p.category ?? null, url: p.url ?? null, channel: p.channel_scope ?? null,
  revenue: p.revenueFig ?? null, units: p.units ?? null, orders: p.orders ?? null, change: p.change ?? null, is_new: !!p.isNew, dropped: !!p.dropped });
function reportProducts(x: any) {
  if (!x) return null;
  const rows = (a: any) => (Array.isArray(a) ? a.map(productRow) : []);
  const all = Array.isArray(x.products) ? x.products : [];
  return { period: x.period ?? null, requested: x.requested ?? null, exact: x.exact ?? null, nearest_note: x.nearestNote ?? null, comparison: x.comparison ?? null,
    scope_label: x.scopeLabel ?? null, channels: x.channels ?? [], categories: x.categories ?? [],
    sales_source: x.salesSource ? { label: x.salesSource.label ?? null, updated_at: iso(x.salesSource.updated_at ?? x.salesSource.updatedAt) } : null,
    totals: { products: all.filter((p: any) => !p.dropped).length, dropped: all.filter((p: any) => p.dropped).length },
    top: rows(x.revenueLeaders), growing: rows(x.growing), declining: rows(x.declining), new_gaining: rows(x.newGaining),
    dropped: rows(all.filter((p: any) => p.dropped)).slice(0, 20) };
}
function reportCorporate(c: any) {
  if (!c) return null;
  const w = c.workflow?.ok ? c.workflow : null;
  return { sample_signups: c.sample_signups ? { count: c.sample_signups.count ?? null, checked_at: iso(c.sample_signups.checked_at) } : null,
    workflow: w ? { as_of: iso(w.as_of), sample_progress: w.sample_progress, follow_ups: w.follow_ups,
      recent: (w.recent ?? []).map((r: any) => ({ kind: r.kind, title: r.title, at: iso(r.at), status: r.status })) } : null };
}
const reportCorporateGifts = (g: any) => (g ? { completed: (g.completed ?? []).map((x: any) => ({ title: x.title, owner: x.owner ?? null,
  marketplaces: x.marketplaces ?? [], completed_on: x.completed_on ?? null, source: x.source ?? null, kind: x.kind ?? null })) } : null);

async function viaRoute(path: string, params: Record<string, string | null | undefined> = {}) {
  if (!router) { router = new Router(); registerWork(router); registerReports(router); }
  const url = new URL(`https://readonly.invalid/api${path}`);
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
  const found = router.match("GET", path);
  if (!found || found === "method" || found.route.role !== "viewer") throw notFound();
  return guard(() => found.route.h({ req: new Request(url), url, params: found.params, session: READER }));
}
async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e: any) {
    if ((e as any)?.code === "57014" || e instanceof ReadonlyAbandoned) throw e; // timeouts: reported as 504 by inReadonlyScope
    if (e instanceof ApiError) throw e;
    if (e instanceof HttpError) { if (e.status === 400) throw invalid(e.message); if (e.status === 404) throw notFound(); }
    if (/DATABASE_URL|ECONNREFUSED|Connection terminated|timeout/i.test(String(e?.message))) throw unavailable("The database could not be read.");
    throw e;
  }
}
const iso = (v: unknown) => (v ? new Date(v as any).toISOString() : null);
const figure = (f: any) => (f ? { state: f.state, value: f.value ?? null, note: f.note ?? null, flag: f.flag ?? null } : null);
async function rangeOf(q: any) {
  if (q.from) return { start: q.from as string, end: q.to as string };
  const r = await guard(() => defaultRange());
  return r;
}
const GP_METRICS = new Set(["gross_profit", "gross_profit_revenue_basis", "margin", "product_cost", "shipping_cost"]);

/**
 * Every dataset read runs inside withReadonlyScope (server/db.ts): one connection, a READ ONLY transaction and a
 * statement timeout, so the database refuses writes and stops slow statements even after the API stops waiting.
 */
function inReadonlyScope(datasets: Record<string, any>): Record<string, any> {
  const run = async (fn: () => Promise<any>, signal?: AbortSignal) => {
    try { return await withReadonlyScope(fn, signal); } catch (e: any) {
      if (e instanceof ReadonlyAbandoned || e?.code === "57014") throw new ApiError(504, "source_timeout", "The source did not answer in time.");
      throw e;
    }
  };
  for (const d of Object.values(datasets)) {
    const list = d.list, detail = d.detail;
    d.list = (ctx: Ctx) => run(() => list(ctx), ctx.signal);
    if (detail) d.detail = (ctx: Ctx, id: string) => run(() => detail(ctx, id), ctx.signal);
  }
  return datasets;
}

export const readonlyHandler = createReadonlyApi({
  app: READONLY_APP,
  otherSecrets: ["SESSION_SECRET", "GOOGLE_CLIENT_SECRET", "GROSS_PROFIT_REPORTING_SECRET", "PLANT_BREAKDOWN_REPORTING_KEY", "CORPORATE_GIFTING_REPORTING_SECRET",
    "GIFT_IMPORT_SECRET", "SLACK_REVIEW_INGEST_SECRET", "SHEET_READER_KEY", "GOOGLE_SYNC_REFRESH_TOKEN", "TASK_TRACKER_REPORTING_SECRET", "TASK_TRACKER_PLANNING_SECRET", "GIFT_FEED_SECRETS"],
  maxConcurrent: 1, // one read-only database read per instance: the pool is small and the app comes first
  datasets: inReadonlyScope({
    metrics: {
      description: "Headline figures for one business and period (as on the business summary), with comparison, coverage and sources. Without from/to: the app's default period.",
      pollMinutes: 60, cacheMs: 60_000, timezone: OPERATIONS_TZ,
      query: { params: { business: BUSINESS, compare: COMPARE }, dates: { maxDays: 731 } },
      list: async ({ query }: Ctx) => {
        const b = query.filters.business;
        if (!b) throw invalid("business is required (sb, p2s or perksradar).");
        const range = await rangeOf(query);
        if (!range) return { data: [], status: "empty", status_reasons: ["no_figures_imported"] };
        const cmp = (query.filters.compare ?? "previous_period") === "none" ? null : (query.filters.compare ?? "previous_period") as any;
        const ms: any[] = await guard(() => businessHeadline(b, range, cmp));
        const data = ms.filter((m) => !GP_METRICS.has(m.key)).map((m) => ({
          key: m.key, label: m.label, unit: m.unit, value: figure(m.value), prior: figure(m.prior), prior_period: m.priorRange ? { from: m.priorRange.start, to: m.priorRange.end } : null,
          change: m.change ?? null, partial_note: m.partialNote ?? null, covered: m.covered ? { from: m.covered.start, to: m.covered.end } : null,
          coverage: m.coverage ? { status: m.coverage.status, granularity: m.coverage.granularity ?? null, partial: m.coverage.partial ?? null } : null,
          timezone: m.timezone ?? null, sources: (m.sources ?? []).map((s: any) => ({ id: s.id, label: s.label, updated_at: iso(s.updatedAt) })),
          latest_reported: m.latest ? { value: figure(m.latest.value), period: m.latest.period ? { from: m.latest.period.start, to: m.latest.period.end } : null, granularity: m.latest.granularity ?? null } : null,
        }));
        const reasons = data.some((m) => m.value?.state !== "value") ? ["some_figures_missing_or_incomplete"] : [];
        const updated = data.flatMap((m) => m.sources.map((s: any) => s.updated_at)).filter(Boolean).sort().pop() ?? null;
        return { data, period: { from: range.start, to: range.end }, status: reasons.length ? "partial" : "ok", status_reasons: reasons, data_updated_at: updated, filters: { compare: query.filters.compare ?? "previous_period" } };
      },
    },
    advertising: {
      description: "Ad campaign performance by platform for a period (spend, CPA, ROAS, status), with the same counting rules as the Advertising page.",
      pollMinutes: 360, cacheMs: 60_000, timezone: OPERATIONS_TZ, currency: "USD",
      query: { params: { business: BUSINESS }, dates: { maxDays: 731 } },
      list: async ({ query }: Ctx) => {
        const range = await rangeOf(query);
        if (!range) return { data: [], status: "empty", status_reasons: ["no_figures_imported"] };
        const groups: any[] = await guard(() => advertising(query.filters.business ?? null, range));
        return { period: { from: range.start, to: range.end }, data: groups.map((g) => ({
          business: g.business, platform: g.platform, month_spend: figure(g.monthSpend),
          campaigns: g.campaigns.map((c: any) => ({ id: c.id, name: c.name, status: c.status, status_observed_at: iso(c.statusObservedAt), spend: figure(c.spend), cpa: figure(c.cpa), roas: figure(c.roas),
            daily_budget: figure(c.dailyBudget), acquisition_event: c.acquisitionEvent ?? null, attribution: c.attribution ?? null, periods: (c.periods ?? []).map((p: any) => ({ from: p.start, to: p.end })) })),
        })) };
      },
    },
    promotions: {
      description: "Promotions, launches and special collections with execution status and task progress.",
      pollMinutes: 360, cacheMs: 60_000, timezone: OPERATIONS_TZ,
      query: { params: { business: BUSINESS, year: { re: /^\d{4}$/ } }, page: { default: 100, max: 500 } },
      list: async ({ query }: Ctx) => {
        let rows: any[] = await guard(() => promotionList(query.filters.business ?? null));
        if (query.filters.year) rows = rows.filter((p) => String(p.year) === query.filters.year);
        const data = rows.map((p) => ({ id: p.id, business_id: p.business_id, year: p.year, kind: p.kind, title: p.title, start_date: p.start_date ?? null, end_date: p.end_date ?? null,
          date_text: p.date_text ?? null, offer: p.offer ?? null, customer_discount: p.customer_discount === null || p.customer_discount === undefined ? null : Number(p.customer_discount),
          feature_date: p.feature_date ?? null, prep_deadline: p.prep_deadline ?? null, execution_status: p.execution_status, owner: p.owner ?? null,
          task_count: p.task_count ?? 0, task_done: p.task_done ?? 0, updated_at: iso(p.updated_at) }));
        const { page, pagination } = paginate(data, query);
        return { data: page, pagination, filters: { business_date: todayIn(OPERATIONS_TZ) } };
      },
    },
    tasks: {
      description: "Marketing Dashboard's own tasks (Task Tracker copies excluded; read those from Task Tracker), with recurring tasks expanded for the window.",
      pollMinutes: 60, cacheMs: 30_000, timezone: OPERATIONS_TZ,
      query: { params: { business: BUSINESS, status: { re: /^[a-z_]{1,30}$/ } }, dates: { maxDays: 366 }, page: { default: 100, max: 500 } },
      list: async ({ query }: Ctx) => {
        const out: any = await viaRoute("/tasks", { business: query.filters.business, status: query.filters.status, from: query.from, to: query.to });
        const own = out.items.filter((t: any) => !t.read_only && t.source !== "task_tracker");
        const data = own.map((t: any) => ({ id: t.occurrence ? `${t.id}:${t.occurrence}` : t.id, task_id: t.id, title: t.title, business_id: t.business_id, activity: t.activity ?? null,
          owner: t.owner ?? null, status: t.status, due_date: t.due_date ?? null, occurrence_date: t.occurrence ?? null, recurrence: t.recurrence ?? null,
          promotion: t.promotion_id ? { id: t.promotion_id, title: t.promotion_title ?? null } : null, completed_at: iso(t.completed_at), source: t.source ?? "dashboard", updated_at: iso(t.updated_at) }));
        const { page, pagination } = paginate(data, query);
        return { data: page, pagination, period: { from: out.window.from, to: out.window.to } };
      },
    },
    reports: {
      description: "Saved reports with their revisions (detail: the latest published revision's content).",
      pollMinutes: 360, cacheMs: 60_000, timezone: OPERATIONS_TZ,
      query: { params: { business: { values: ["sb", "p2s", "perksradar", "all"] }, kind: { re: /^[a-z_]{1,30}$/ } }, page: { default: 50, max: 200 } },
      list: async ({ query }: Ctx) => {
        const rows = (await viaRoute("/reports", { business: query.filters.business, kind: query.filters.kind })) as any[];
        const data = rows.map((r) => {
          const pub = (r.revisions ?? []).filter((v: any) => v.state === "published").sort((a: any, b: any) => b.revision - a.revision);
          return { id: r.id, kind: r.kind, business_id: r.business_id ?? null, title: r.title, period: { from: r.period_start, to: r.period_end },
            // automatic: compiled by the dashboard itself; manual: made on the Reports page. Drafts are listed by number only.
            origin: r.origin ?? "manual",
            report_state: pub.length ? (pub[0].corrects_revision != null ? "corrected" : "final") : "draft",
            current_revision: pub[0]?.revision ?? null, current_published_at: iso(pub[0]?.published_at),
            revisions: (r.revisions ?? []).map((v: any) => ({ revision: v.revision, state: v.state, published_at: iso(v.published_at), corrects_revision: v.corrects_revision ?? null })),
            created_at: iso(r.created_at) };
        });
        const { page, pagination } = paginate(data, query);
        return { data: page, pagination };
      },
      idRe: UUID,
      // ?revision=N reads that published revision (earlier ones stay readable); without it, the latest published one.
      detailQuery: { params: { revision: { re: /^[1-9]\d{0,5}$/ } } },
      detail: async (ctx: Ctx, id: string) => {
        const out: any = await viaRoute(`/reports/${id}`, { revision: ctx.query.filters.revision });
        const rev = out.revision && out.revision.state === "published" ? out.revision : null;
        const c = rev?.content ?? null;
        const cmp = rev?.completeness ?? null;
        return {
          data: { id: out.report.id, kind: out.report.kind, business_id: out.report.business_id ?? null, title: out.report.title, period: { from: out.report.period_start, to: out.report.period_end },
            origin: out.report.origin ?? "manual",
            report_state: rev ? (rev.corrects_revision != null ? "corrected" : "final") : null,
            published_revision: rev ? { revision: rev.revision, published_at: iso(rev.published_at), corrects_revision: rev.corrects_revision ?? null, correction_note: rev.correction_note ?? null,
              // Automatic reports: weekly figures still missing when compiled and each source's last update (null for manual reports).
              completeness: cmp ? { complete: !!cmp.complete, missing_weekly_figures: cmp.missing_weekly_figures ?? [],
                source_updates: (cmp.source_updates ?? []).map((x: any) => ({ source: x.label, updated_at: iso(x.updated_at) })) } : null,
              content: c ? {
              period: c.period ?? null, generated_on: c.generated_on ?? null, performance: c.performance ?? null,
              channels: c.channels ?? null, funnel: c.funnel ?? null, advertising: c.advertising ?? null,
              promotions: c.promotions ?? null, activities: c.activities ?? null,
              products: reportProducts(c.products), p2s_products: reportProducts(c.p2s_products),
              corporate: reportCorporate(c.corporate), corporate_gifts: reportCorporateGifts(c.corporate_gifts) } : null } : null },
          status: rev ? "ok" : "empty", status_reasons: rev ? [] : ["no_published_revision"], data_updated_at: iso(rev?.published_at),
        };
      },
    },
    sources: {
      description: "Import sources and their last successful update, plus missing weekly figures (no error text).",
      pollMinutes: 60, cacheMs: 60_000, query: {},
      list: async () => {
        const s: any = await guard(() => sourceStatus());
        return { data: {
          sources: s.sources.map((x: any) => ({ id: x.id, label: x.label, business_id: x.business_id ?? null, kind: x.kind, status: x.status, blocked_reason: x.blocked_reason ?? null,
            last_success_at: iso(x.last_success_at), last_failure_at: iso(x.last_failure_at), last_collected_at: iso(x.last_collected), has_error: !!x.last_error })),
          sheets: s.sheets.map((x: any) => ({ id: x.id, label: x.label, role: x.role, business_id: x.business_id ?? null, year: x.year ?? null, active: !!x.active,
            last_success_at: iso(x.last_success_at), last_attempt_at: iso(x.last_attempt_at), has_error: !!x.last_error })),
          missing_weekly_figures: s.weekly?.missing ?? [], stale_count: s.staleCount,
        } };
      },
    },
  }),
});

export async function handleReadonly(req: Request): Promise<Response> {
  return readonlyHandler(req, process.env);
}
