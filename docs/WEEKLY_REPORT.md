# Automatic weekly report

The dashboard compiles one Marketing report per reporting week (Saturday to Friday, due from the following Tuesday,
Vietnam time) and sends it to Command Center.

## When it runs

- **After an accepted import.** Each accepted submission or sync queues one `weekly_report` job (imports close
  together share it). Nothing runs on a timer when nothing changed.
- **The due week** is compiled once its weekly figures (SB ad spend, SB conversion rate, P2S ad spend) are all in.
  Until then the job reports "waiting" and writes nothing.
- **Corrections.** For automatic reports from the last 8 weeks, a later accepted import is compared with the latest
  revision by fingerprint (read times excluded). If the content changed, a correction revision is added. Earlier
  revisions are never changed.
- **Retry.** The 15-minute schedule only re-queues a failed check, an undelivered revision (up to 48 attempts), or an
  import whose own check never ran.
- **Manual.** Reports → Weekly → "Check now" runs the same check. "Compile with missing figures" compiles the due week
  anyway and labels the report as incomplete.

Manual reports are never touched. One automatic report per week is enforced by a unique index; concurrent checks are
serialised by a per-week advisory lock.

## Delivery to Command Center

Each published automatic revision gets one delivery row. The dashboard POSTs `{report_id, revision}` to
`COMMAND_CENTER_REPORT_HOOK_URL` with `x-mkd-report-ts` and
`x-mkd-report-signature = hex(HMAC-SHA256(secret, "<ts>.<report_id>.<revision>"))`. The body carries no report
content: Command Center fetches each published revision it is missing through the read-only API. A revision
compiled while the hook settings are missing is held as not configured and sent on the next scheduled check after
the settings are added.

## Read-only API

`/datasets/reports` adds `origin`, `report_state` (final, corrected or draft) and `current_revision`.
`/datasets/reports/:id` (or `?revision=N` for one published revision) adds the revision's `corrects_revision`, `correction_note` and `completeness`
(`complete`, `missing_weekly_figures`, `source_updates`). Content is the full report except profitability: product lists
and the corporate gifting summary are reduced to sales figures and status lines (no vendors, costs, profit or margin).
