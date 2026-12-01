-- Gift catalog classification (shared by the Marketing Dashboard, Plant Revenue Breakdown and Gross Profit).
-- The catalog copy is refreshed from the store's public catalog; classifications are applied automatically by the
-- classifier and corrected by the catalog editor. Real classifications, the classifier prompt and business rules
-- live only in these tables, never in the repository. Rollback: db/rollback/021_gift_catalog.down.sql

-- Products and variants as last read from the store (stable store ids are the identity).
create table gift_catalog_products (
  product_id text primary key check (product_id ~ '^[0-9]{1,20}$'),
  handle text not null,
  title text not null,
  product_type text,
  tags text[] not null default '{}',
  body_text text not null default '',
  collections jsonb not null default '[]',       -- [{id, handle, title}]
  options jsonb not null default '[]',           -- [{name, values[]}]
  image_url text,
  content_hash text not null,                    -- title, description, collections and options: a change reclassifies
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  removed_at timestamptz,                        -- no longer in the store's catalog (kept for history)
  rerun_requested_at timestamptz,                -- explicit re-run (e.g. after a configuration change)
  updated_at timestamptz not null default now()
);
create index gift_catalog_products_title on gift_catalog_products (lower(title));

create table gift_catalog_variants (
  variant_id text primary key check (variant_id ~ '^[0-9]{1,20}$'),
  product_id text not null references gift_catalog_products(product_id) on delete cascade,
  title text not null,
  sku text,
  option_values text[] not null default '{}',
  position int not null default 1,
  last_seen_at timestamptz not null default now(),
  removed_at timestamptz
);
create index gift_catalog_variants_product on gift_catalog_variants (product_id);
create index gift_catalog_variants_sku on gift_catalog_variants (sku) where sku is not null;

-- Collection membership, read a few collections per run (oldest first) so a slow or rate-limited store never
-- blocks the refresh. Classification waits until every collection has been read once.
create table gift_catalog_collections (
  collection_id text primary key check (collection_id ~ '^[0-9]{1,20}$'),
  handle text not null,
  title text not null,
  product_ids text[] not null default '{}',
  read_at timestamptz,                           -- null = membership not read yet
  removed_at timestamptz
);

-- Current value of each classified field. Product rows hold defaults; variant rows hold overrides only.
-- status: auto (applied by the classifier), needs_review, manual (corrected by the editor), unspecified.
-- A manual value is locked against automatic replacement until the editor unlocks it.
create table gift_class_fields (
  target_type text not null check (target_type in ('product', 'variant')),
  target_id text not null,
  product_id text not null references gift_catalog_products(product_id) on delete cascade,
  field text not null check (field in ('product_format','accessory_subtype','personalization','plant_included','sales_format','pack_size',
                                       'revenue_group','occasions','recipients','min_quantity','processing_days','personalization_lead_days','shipping')),
  value jsonb,                                    -- null = not specified
  status text not null check (status in ('auto', 'needs_review', 'manual', 'unspecified')),
  locked boolean not null default false,
  evidence jsonb not null default '[]',           -- [{source, text}]: quotes from the product's own details
  reason text,
  confidence numeric(4,3),
  classifier_version text,                        -- model/rule version that produced an automatic value
  updated_at timestamptz not null default now(),
  updated_by text not null,
  primary key (target_type, target_id, field),
  check (locked = false or status = 'manual')
);
create index gift_class_fields_product on gift_class_fields (product_id);
create index gift_class_fields_review on gift_class_fields (status) where status = 'needs_review';

-- One row per classifier attempt on a product: decides what still needs (re)classifying.
create table gift_class_runs (
  id bigserial primary key,
  product_id text not null references gift_catalog_products(product_id) on delete cascade,
  content_hash text not null,
  classifier_version text not null,
  outcome text not null check (outcome in ('classified', 'failed')),
  error text,
  ran_at timestamptz not null default now()
);
create index gift_class_runs_latest on gift_class_runs (product_id, ran_at desc);

-- Classification versions. Each automatic run, correction or catalog change that changes any variant's effective
-- classification or its matching details (SKU, SKU uniqueness, titles) adds a version; the variant's effective classification at that version is kept, so reports can name the version
-- they used and are never rewritten silently.
create table gift_class_versions (
  version int primary key,
  created_at timestamptz not null default now(),
  actor text not null,
  reason text not null,
  changed_variants int not null
);
create table gift_class_variant_history (
  variant_id text not null,
  version int not null references gift_class_versions(version),
  product_id text not null,
  effective jsonb not null,                       -- field -> value (resolved: variant override, else product default)
  match jsonb not null,                           -- matching details at this version: sku, sku_unique, product and variant titles
  primary key (variant_id, version)
);
create index gift_class_variant_history_version on gift_class_variant_history (version);

-- Audit history of every change (automatic, correction, lock, unlock, bulk).
create table gift_class_audit (
  id bigserial primary key,
  at timestamptz not null default now(),
  actor text not null,
  action text not null check (action in ('auto', 'correct', 'lock', 'unlock', 'bulk', 'rerun')),
  product_id text not null,
  variant_id text,
  field text,
  old_value jsonb,
  new_value jsonb,
  old_status text,
  new_status text,
  note text
);
create index gift_class_audit_product on gift_class_audit (product_id, at desc);

-- Private classifier configuration (prompt, business rules, model). Never sent to the browser; only its version
-- (a hash) is shown. Exactly one active row.
create table gift_classifier_config (
  id bigserial primary key,
  version text not null unique,
  prompt text not null check (length(prompt) between 20 and 60000),
  rules jsonb not null default '{}',
  model text not null check (length(model) between 1 and 120),
  active boolean not null default false,
  created_at timestamptz not null default now(),
  created_by text not null
);
create unique index gift_classifier_config_one_active on gift_classifier_config (active) where active;

create table gift_catalog_refreshes (
  id bigserial primary key,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  outcome text check (outcome in ('succeeded', 'partial', 'failed')),
  products_seen int,
  products_changed int,
  products_removed int,
  collections_read int,
  classified int,
  classify_failed int,
  pending int,
  error text
);

alter table sync_jobs drop constraint sync_jobs_kind_check;
alter table sync_jobs add constraint sync_jobs_kind_check check (kind in ('sheet', 'plant_breakdown', 'gross_profit', 'corporate_gifting', 'task_tracker', 'gift_catalog'));

insert into source_connections (id, label, business_id, kind, status, blocked_reason, config) values
  ('pull.gift_catalog', 'Gift catalog', 'sb', 'pull', 'not_configured', null, '{"seeded":"true"}')
on conflict (id) do nothing;
