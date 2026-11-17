# Slack Review

A private queue of task suggestions found in team Slack messages, shown as the **Slack Review** subtab
under Marketing Planning.

## Who can see it

Only the planning owner. Everyone else, admins included, gets the same answer as if the feature did not
exist. Suggestions never appear in shared views, exports, reports or logs.

## What you can do

- **Review** each suggestion with its Slack context. Fields the scanner could not support are left
  blank for you to decide.
- **Create task:** after a preview, send one task to Task Tracker. Only the fields you approve are sent;
  Slack text and links stay in the dashboard.
- **Add to plan:** put the suggestion into a draft plan instead. Sending it to Task Tracker is optional.
- **Resolve** or **Dismiss** a suggestion; either can be returned to review later. Later scans never
  reopen it or duplicate it.
- **Bulk actions:** select several rows to resolve, dismiss, return to review or add to a plan.
- **Occasions:** suggestions can be linked to a gift occasion and then appear on the owner's planning
  timeline.

Task creation uses the same safe delivery as Marketing Planning: at most one task per suggestion, and a
lost answer is settled before anything else can change.

The scanner and its setup are described in the team's private operator documentation
([SLACK_REVIEW_SCANNER.md](SLACK_REVIEW_SCANNER.md)).

## Requests Task Tracker already has from Slack

When Task Tracker has already created a task for the same Slack request, the waiting suggestion is linked to that
task instead of being sent again, so one request never becomes two tasks. Anything that can't be matched exactly
stays in the normal review.
