# Changelog

Notable changes to this project. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0]

### Added

- Holidays per account (`holidays`, such as `2026-12-25, 2026-12-26`): dates in the account's time zone on which its business hours don't count. Databases from 0.1.0 get the new column the first time owlbox opens them.
- Business hours can run through the night, such as `Sun-Thu 22:00-06:00 America/New_York`: an end before the start is on the next day, and the night belongs to the day it starts on.
- `since` and `until` filter the inbox, `listTickets` and the CSV export by the day tickets were created, such as a month, in the inbox's time zone.

## [0.1.0]

### Added

- A Slack app over Socket Mode, created by each company from `owlbox manifest` as its own internal app. Slack never needs to reach the server. During a refresh the old connection stays open until the new one says hello; dropped connections are logged.
- Customer channels mapped to accounts. Each new top-level message from a customer (a member of another organisation, or a guest of your workspace) becomes a ticket; its thread is the conversation. Replies, edits and deletions follow the thread.
- Statuses open, pending and solved, changed by emoji (only by your own people), by buttons on a ticket card in your internal channel, or in the inbox. A customer's reply opens a pending or solved ticket again. Assignees.
- First-response and resolution targets per account, counted in business hours and the account's time zone when it has them. The resolution clock pauses while a ticket is pending or solved. One alert per missed target, in your internal channel, and a daily digest, posted at least once: before trying again, owlbox looks for an earlier post whose answer was lost. Targets must fit into a year of the account's business hours; a deadline that still doesn't fit never stops a ticket.
- A web inbox with filters by account, status, assignee and lateness, a ticket view that mirrors the Slack thread, assign and solve, CSV export, an audit log, light and dark themes, and a layout that works on a phone. No JavaScript.
- Sign in with Slack for people an admin added, and one-time sign-in links from the CLI for the first admin.
- Issues in GitHub or Linear from a ticket, with a dry run that shows what would be sent. Tokens come from the environment only.
- A JSON API described in `openapi.json`, generated from the same table of operations that the pages, the `owlbox` CLI and the MCP server use. Every change can run as a dry run.
- `owlbox backup` and `owlbox restore`, a health endpoint, a Dockerfile and a compose example.

### Security

- owlbox never posts in customer channels, and refuses to post in a channel shared with another organisation, checked when an admin picks it and again before each post.
- Slack text is escaped in the inbox (links only to http, https and mailto) and in every message owlbox posts (Block Kit text is `verbatim`), so customer text can't mention anyone, link anywhere or form markup. CSV cells that a spreadsheet would run as formulas are neutralised. Customer text and names in GitHub and Linear issues are fenced, and owlbox creates GitHub issues only in private repositories.
- Tokens are never stored in the database or written to a log. API tokens, sessions and sign-in links are stored only as hashes.
- CSRF tokens on every form, `__Host-` cookies, a Content-Security-Policy that allows no scripts, and rate limits on sign-in, the API and issue creation.
- Slack retries are handled once, by event ID. Every channel, thread, person and button press is checked against owlbox's own records; someone Slack can't describe counts as a customer.
- Deactivating someone deletes their sessions and API tokens. Alerts, cards and the digest are written when they are posted, so no customer text waits in the queue, and nothing posted is kept.
- The MCP server offers admin tools only with `--admin`, because ticket text is written by customers.
