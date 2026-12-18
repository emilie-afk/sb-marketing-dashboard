-- Automatic weekly report. Once the dashboard's weekly figures for a due Saturday–Friday week are in (the week is due
-- from the Tuesday after it, Vietnam time), the all-business weekly report is compiled from the saved figures and
-- published as revision 1. A later change to that week's data adds a correction revision; earlier revisions stay.
-- Manual reports are unchanged. Rollback: db/rollback/022_weekly_report_automation.down.sql

-- Who made the report: a person on the Reports page (manual) or the automatic weekly compilation.
alter table reports add column origin text not null default 'manual' check (origin in ('manual', 'automatic'));
-- One automatic report per week (business_id is null for all-business reports, so the table's unique key does not apply).
create unique index reports_one_automatic on reports (kind, period_start, period_end) where origin = 'automatic';

-- Set when a revision is written (published revisions never change afterwards):
--   fingerprint   hash of the figures, without read times, to tell a real data change from a repeat check
--   completeness  weekly figures still missing when compiled, and each source's last update
alter table report_revisions add column fingerprint text;
alter table report_revisions add column completeness jsonb;

-- Delivery of automatic revisions to the Command Center (kept apart from the immutable revisions).
create table report_deliveries (
  revision_id uuid primary key references report_revisions(id) on delete cascade,
  target text not null default 'command_center',
  status text not null default 'pending' check (status in ('pending', 'delivered', 'failed', 'not_configured')),
  attempts int not null default 0,
  last_attempt_at timestamptz,
  delivered_at timestamptz,
  last_error text
);

-- State of the automatic compilation (one row).
create table weekly_report_state (
  id int primary key default 1 check (id = 1),
  last_import_seen timestamptz,                  -- newest accepted import the last successful check considered
  last_checked_at timestamptz,
  last_outcome text,
  last_error text
);
insert into weekly_report_state (id) values (1);

alter table sync_jobs drop constraint sync_jobs_kind_check;
alter table sync_jobs add constraint sync_jobs_kind_check check (kind in ('sheet', 'plant_breakdown', 'gross_profit', 'corporate_gifting', 'task_tracker', 'weekly_report'));
