# Corporate Gifts tasks

Open Corporate Gifts requests can be reviewed in Marketing Planning and turned into Task Tracker tasks, where they
appear in **Marketing Tasks** with a **Corporate Gifts** tag.

- **Review:** each request arrives as a draft. Edit it, or select several and apply an assignee or due date to all of
  them.
- **Act:** send a draft to Task Tracker, add it to an existing task, resolve it (handled, no task needed) or dismiss it.
  Resolving is shared with the Corporate Gifts app, so a request closed in either app is closed in both.
- **Safe delivery:** sending is idempotent. Retrying never creates a second task, and a request that Task Tracker
  already created from Slack is linked instead of sent again.
- **Status:** each change is reported back to Corporate Gifts, and completed items appear in the weekly report.

Schema changes ship as numbered migrations in `db/migrations`, each with a rollback in `db/rollback`. Setup, routing
rules and operating procedures are in the team's private operator documentation.
