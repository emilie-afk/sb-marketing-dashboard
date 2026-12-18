-- Rolls back 022. Automatic reports and their revisions stay as ordinary reports (origin is dropped); delivery records
-- and the compilation state are removed. Run only after removing the weekly_report job code.
delete from sync_jobs where kind = 'weekly_report';
alter table sync_jobs drop constraint sync_jobs_kind_check;
alter table sync_jobs add constraint sync_jobs_kind_check check (kind in ('sheet', 'plant_breakdown', 'gross_profit', 'corporate_gifting', 'task_tracker'));
drop table if exists weekly_report_state;
drop table if exists report_deliveries;
alter table report_revisions drop column if exists completeness;
alter table report_revisions drop column if exists fingerprint;
drop index if exists reports_one_automatic;
alter table reports drop column if exists origin;
delete from schema_migrations where name = '022_weekly_report_automation.sql';
