-- Gift-product sales and rule-identified corporate orders from Shopify order lines (shared/giftSales.ts).
-- The collector sends an order-line export and an independent day-totals export (a daily series: every day listed,
-- zero days included) for the same finished days; a batch is stored only when both parse and reconcile. Each day is
-- owned by its newest collection; a re-read whose content matches the day's current owner only confirms it, and an
-- older collection never replaces a newer one. Replaced batches stay for history. Lines carry no customer details.
-- Classification is separate from sales: it is applied at read time with the newest automatic classification revision.
-- Private settings (excluded channels, service products, corporate channels and their verification) live in
-- source_connections.config for 'shopify.gift_sales', never in the repository. Rollback: db/rollback/023_gift_sales.down.sql

insert into source_connections (id, label, business_id, kind, status, config)
values ('shopify.gift_sales', 'Shopify order lines (gift sales)', 'sb', 'submission', 'not_configured', '{}'::jsonb)
on conflict (id) do nothing;

create table gift_sales_batches (
  id bigserial primary key,
  run_id text not null check (run_id ~ '^[A-Za-z0-9_.:-]{3,120}$'),
  period_start date not null,
  period_end date not null check (period_end >= period_start),
  timezone text not null,
  currency text not null,
  collected_at timestamptz not null,
  received_at timestamptz not null default now(),
  content_hash text not null,
  status text not null check (status in ('accepted', 'rejected')),
  problems jsonb not null default '[]',
  reconciliation jsonb not null default '{}',
  row_count int not null default 0
);
create index gift_sales_batches_received on gift_sales_batches (received_at desc);

create table gift_sales_lines (
  batch_id bigint not null references gift_sales_batches(id) on delete cascade,
  line_key text not null,                         -- day|order|channel|line type|product|variant|sku
  day date not null,
  order_name text not null,
  sales_channel text not null,
  line_type text not null check (line_type in ('product', 'shipping', 'adjustment', 'other')),
  line_type_raw text not null,
  product_id text,
  variant_id text,
  sku text,
  qty_ordered int not null,
  qty_reversed int not null,
  net_items int not null,
  gross numeric(14,2) not null,
  discounts numeric(14,2) not null,
  reversals numeric(14,2) not null,
  net numeric(14,2) not null,
  shipping numeric(14,2) not null,
  taxes numeric(14,2) not null,
  total numeric(14,2) not null,
  primary key (batch_id, line_key)
);
create index gift_sales_lines_day on gift_sales_lines (day, batch_id);
create index gift_sales_lines_order on gift_sales_lines (order_name);

-- Which batch owns each day now, and every earlier owner (a correction keeps what it replaced). day_hash identifies the
-- day's content (lines and totals), so a re-read is compared with what is current, never with older history.
create table gift_sales_days (
  day date primary key,
  batch_id bigint not null references gift_sales_batches(id),
  day_hash text not null,
  collected_at timestamptz not null,              -- collection that produced the current content
  confirmed_at timestamptz not null,              -- newest collection that found the same content
  updated_at timestamptz not null default now()
);
create table gift_sales_day_history (
  day date not null,
  batch_id bigint not null references gift_sales_batches(id),
  replaced_batch_id bigint references gift_sales_batches(id),
  at timestamptz not null default now()
);
create index gift_sales_day_history_day on gift_sales_day_history (day, at desc);

-- Automatic classification revisions: one per Gift Catalog version, created when a newer version is seen. Every period
-- is reported with the newest one and names it; sales corrections never change which revision applies.
create table gift_sales_class_revisions (
  revision serial primary key,
  catalog_version int not null unique,
  created_at timestamptz not null default now()
);

-- Every change that can alter a saved report (sales content of some days, or a classification revision for all days),
-- so the weekly report's correction check sees gift-sales changes as it sees accepted imports.
create table gift_sales_changes (
  id bigserial primary key,
  at timestamptz not null default now(),
  kind text not null check (kind in ('sales', 'classification')),
  from_day date,
  to_day date
);
-- from_day/to_day: the days whose figures the change can affect (null = unknown, treated as affecting recent weeks only).
create view report_source_changes as
  select received_at as at, period_start as from_day, period_end as to_day from import_runs where outcome = 'accepted'
  union all
  select at, from_day, to_day from gift_sales_changes;

-- Exceptions raised automatically (rejected uploads, collection failures). Closed when a later batch for the same days
-- reconciles. Shown in the report with the source, period and reason; nobody has to approve anything.
create table gift_sales_exceptions (
  id bigserial primary key,
  source text not null,
  stage text not null,
  period_start date not null,
  period_end date not null,
  reason text not null,
  detail jsonb not null default '{}',
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  occurrences int not null default 1,
  resolved_at timestamptz
);
create unique index gift_sales_exceptions_open on gift_sales_exceptions (source, stage, period_start, period_end, reason) where resolved_at is null;
