-- Rolls back 021. Removes the gift catalog copy, its classifications, versions, audit history and the private
-- classifier configuration. Export what must be kept first. Reports in other apps keep the version numbers they saved.
delete from sync_jobs where kind = 'gift_catalog';
alter table sync_jobs drop constraint sync_jobs_kind_check;
alter table sync_jobs add constraint sync_jobs_kind_check check (kind in ('sheet', 'plant_breakdown', 'gross_profit', 'corporate_gifting', 'task_tracker'));
delete from source_connections where id = 'pull.gift_catalog';
drop table if exists gift_catalog_refreshes;
drop table if exists gift_classifier_config;
drop table if exists gift_class_audit;
drop table if exists gift_class_variant_history;
drop table if exists gift_class_versions;
drop table if exists gift_class_runs;
drop table if exists gift_class_fields;
drop table if exists gift_catalog_variants;
drop table if exists gift_catalog_collections;
drop table if exists gift_catalog_products;
delete from schema_migrations where name = '021_gift_catalog.sql';
