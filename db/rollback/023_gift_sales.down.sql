-- Rolls back 023. Removes stored gift-sales batches, lines, day ownership, classification revisions, changes and
-- exceptions, the report_source_changes view (deploy the previous Dashboard build first: it doesn't use the view), and the
-- source row (its private settings go with it: export source_connections.config for 'shopify.gift_sales' first).
drop view if exists report_source_changes;
drop table if exists gift_sales_exceptions;
drop table if exists gift_sales_changes;
drop table if exists gift_sales_class_revisions;
drop table if exists gift_sales_day_history;
drop table if exists gift_sales_days;
drop table if exists gift_sales_lines;
drop table if exists gift_sales_batches;
delete from source_connections where id = 'shopify.gift_sales';
delete from schema_migrations where name = '023_gift_sales.sql';
