-- Rolls back 021. Removes the gift catalog copy, its classifications, versions, audit history and import log.
-- Export what must be kept first. Reports in other apps keep the version numbers they saved.
drop table if exists gift_catalog_imports;
drop table if exists gift_class_audit;
drop table if exists gift_class_variant_history;
drop table if exists gift_class_versions;
drop table if exists gift_class_runs;
drop table if exists gift_class_fields;
drop table if exists gift_catalog_variants;
drop table if exists gift_catalog_products;
delete from schema_migrations where name = '021_gift_catalog.sql';
