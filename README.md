# owlbox

**Questions your customers ask in shared Slack channels become tickets with an owner and a response clock, on your own server, without per-seat pricing.**

B2B and developer-tool companies support customers in Slack Connect channels. Questions scroll away, nobody owns them, and nobody can say how long customers waited. owlbox watches the channels you choose, turns each new question from a customer into a ticket whose Slack thread is the conversation, times your first response and resolution against each account's targets in its business hours, alerts your team when a target is missed, and gives you a web inbox to work from. It runs as one process with one SQLite file, and Slack never needs to reach your server.

> **Early development.** Everything below is built and covered by tests, but owlbox has not yet run against a real Slack workspace. The Slack side is tested against Socket Mode envelopes and Web API answers in the shapes Slack documents, not against live Slack; the same goes for Sign in with Slack, GitHub and Linear. Try it with one test channel first.

## Why

Help desks built for Slack Connect, such as Pylon, charge per seat ([$89 a seat a month, or $139 on annual contracts](https://www.usepylon.com/pricing), at the time of writing), with a seat minimum for new customers. The open-source help desks (Chatwoot, FreeScout) handle email, chat widgets and social channels, not shared Slack channels. owlbox does the one workflow these teams need, end to end, and runs on your own server.

Running it yourself also suits Slack's rules. Since 29 May 2025, apps that are distributed commercially outside the Slack Marketplace may call `conversations.history` and `conversations.replies` only once a minute, 15 messages at a time; internal apps that a company creates for itself keep the higher limits ([Slack changelog](https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps)). Each company creates owlbox's app in its own workspace from the manifest below, so it is an internal app ("an undistributed app is always internal", [Slack](https://docs.slack.dev/app-management/distribution#app-types)). owlbox also does not depend on those methods: it follows channels through events as they happen.

## What works today

- **Tickets from customer channels.** Mark a channel as a customer channel of an account. Each new top-level message from a customer becomes a ticket, and its thread is the conversation. Replies, edits and deletions follow it.
- **Statuses and owners.** Open, pending and solved, changed by emoji in the channel (your people only), by buttons on the ticket's card in your internal channel, or in the inbox. A customer's reply opens a pending or solved ticket again. Assign tickets to people, or take one with 👀.
- **Response clocks.** First-response and resolution targets per account, counted in its business hours and time zone, without its holidays (or around the clock). The resolution clock pauses while a ticket waits on the customer. One alert per missed target in your internal channel, and a daily digest there.
- **A web inbox.** Filters by account, status, assignee, lateness and the days tickets were created; a ticket page that mirrors the Slack thread, with its clocks and its history; assign and solve; CSV export; an audit log of every change. Light and dark, works on a phone, no JavaScript.
- **Sign-in.** Sign in with Slack for people an admin added. A one-time link from the CLI for the first admin.
- **Issues from tickets.** Create a GitHub or Linear issue from a ticket, with a preview of exactly what would be sent. Tokens come from the environment and are never stored.
- **API first.** Every page uses the JSON API described in [`openapi.json`](openapi.json). The `owlbox` CLI and an MCP server for agents use the same operations, and every change can run as a dry run.
- **Operations.** One process, one SQLite file, `owlbox backup` and `owlbox restore`, `/healthz`, a Dockerfile and a compose example. No telemetry, no third-party scripts, styles or fonts.

## How it works

```
customer channels ──events──▶ Slack ──Socket Mode (outbound WebSocket)──▶ owlbox ──▶ SQLite
                                                                             │
your internal channel ◀── ticket cards, late alerts, digest (chat:write) ────┤
your team ─────────────────── web inbox, CLI, MCP ───────────────────────────┘
```

owlbox opens the connection to Slack, not the other way round, so the server can sit behind your firewall. It never posts in a customer channel: customers see only your people. Cards, alerts and the digest go to one internal channel, and owlbox refuses to post there if that channel is ever shared with another organisation, because they name every customer.

## Quick start

You need a Slack workspace where you can create apps, and Node.js 24.15 or newer (or Docker).

1. **Print the manifest** for the address your team will use (Sign in with Slack needs an `https://` address):

   ```sh
   npm ci && npm run build
   OWLBOX_BASE_URL=https://support.example.com node dist/bin.js manifest > manifest.json
   ```

2. **Create the app.** Open <https://api.slack.com/apps?new_app=1>, choose *From an app manifest*, pick your workspace, paste `manifest.json` and create it. Install it to the workspace and copy the **Bot User OAuth Token** (`xoxb-…`). Under *Basic Information*, *App-Level Tokens*, generate a token with the `connections:write` scope (`xapp-…`).

3. **Run owlbox:**

   ```sh
   export OWLBOX_BASE_URL=https://support.example.com OWLBOX_DATA_DIR=./data
   export SLACK_BOT_TOKEN=xoxb-... SLACK_APP_TOKEN=xapp-...
   node dist/bin.js serve
   ```

   With Docker, use [`compose.yaml`](compose.yaml): it reads the tokens from files. Put a reverse proxy that serves HTTPS in front of port 8080.

4. **Make yourself the first admin.** Find your Slack member ID (your profile, ⋮, *Copy member ID*) and open the link this prints:

   ```sh
   node dist/bin.js create-login-link --slack-user U0123ABCD --yes
   ```

5. **Set it up** in **Settings**, or with the CLI (`owlbox` below is `node dist/bin.js`, run with the same environment):

   ```sh
   owlbox update-settings --alert-channel C0INTERNAL --digest-time 09:00 --time-zone Europe/Berlin --yes
   owlbox create-account --name "Acme" --first-response-minutes 60 --resolution-minutes 960 \
     --hours "Mon-Fri 09:00-17:00 Europe/Berlin" --yes
   owlbox add-channel --channel C0ACMESUP --account 1 --yes
   owlbox add-user --slack-user U0TEAMMATE --role agent --yes
   ```

   Invite the bot to the internal channel and to every customer channel (`/invite @owlbox`). Channel IDs are at the bottom of a channel's details.

## The Slack app

`owlbox manifest` prints the [app manifest](https://docs.slack.dev/reference/app-manifest) for your server: a bot user, Socket Mode on (`settings.socket_mode_enabled`), interactivity on for the card buttons, no request URLs, no token rotation, not distributed. Each company creates its own app from it; there is no shared app and no owlbox service in between.

**Bot scopes**, and why owlbox needs each:

| Scope | Why |
|---|---|
| `channels:history` | Receive messages in public channels the bot is in (the `message.channels` event), and look for its own earlier post before posting again (`conversations.history`) |
| `groups:history` | The same for private channels (`message.groups`) |
| `reactions:read` | See the ✅ ⏳ 👀 reactions that change a ticket's status (`reaction_added`) |
| `users:read` | Look up names, teams and guest status with `users.info`, to tell customers from your staff |
| `channels:read`, `groups:read` | Read a channel's name and whether it is shared with another organisation (`conversations.info`) |
| `chat:write` | Post ticket cards, late alerts and the digest in your internal channel, and update the cards |

**Bot events**: `message.channels` and `message.groups` (new messages, replies, edits and deletions; Slack sends edits and deletions as the `message_changed` and `message_deleted` subtypes) and `reaction_added`. See Slack's [event reference](https://docs.slack.dev/reference/events/message).

**Socket Mode.** owlbox calls `apps.connections.open` with the app-level token, opens the WebSocket it returns, and acknowledges each envelope by sending back its `envelope_id` at once ([Slack](https://docs.slack.dev/apis/events-api/using-socket-mode)). Events are then handled one at a time, in order. Slack may deliver an event again; owlbox records each `event_id` and handles it once. When Slack sends a `disconnect` (it refreshes connections every few hours), owlbox opens a new connection and closes the old one only when the new one says hello. A dropped connection is logged and replaced, with growing pauses after failures.

**Sign in with Slack** ([Slack](https://docs.slack.dev/authentication/sign-in-with-slack)) is optional. Set `SLACK_CLIENT_ID` and `SLACK_CLIENT_SECRET` from the app's *Basic Information*. It asks for `openid profile email` when someone signs in; those scopes are not in the manifest, because Slack does not allow them in the same flow as other scopes. Slack accepts only HTTPS redirect URLs, so it is off for `http://` addresses; use sign-in links there.

## What a bot can see in a shared channel

This depends on both organisations, and it is worth checking with each customer.

- **The bot sees what it is invited to.** It receives events only from channels it is a member of. Someone in your organisation has to add it, and if a customer owns the channel and invited you with posting rights only, your people may not be allowed to add apps ([Slack Help Center](https://slack.com/help/articles/1500012572621)).
- **Messages from the other organisation do arrive.** "Your app will receive messages and events from users on external teams" ([Slack](https://docs.slack.dev/apis/slack-connect)). Files they share arrive without their contents (owlbox shows the message text only).
- **External profiles are limited.** `users.info` withholds some information about people in other organisations, and what it shows depends on the other organisation's profile visibility settings ([Slack](https://slack.com/help/articles/4417558556691)). owlbox needs only a name and a team.
- **The other organisation can remove the bot from the channel only in limited ways**: "Only people from the organisation that added an app can remove it from a channel" ([Slack Help Center](https://slack.com/help/articles/115004151203)). They can still leave or disconnect the channel. We found no setting in Slack's documentation that lets the other organisation hide its messages from an app in a channel the app was added to, but enterprise policies change; ask your customer's admins if in doubt.
- **Who counts as a customer.** Slack has no single field for "external" ([Slack](https://docs.slack.dev/apis/slack-connect#external)). owlbox treats a member as your own staff when their team is your workspace (from `auth.test`), a team listed in `OWLBOX_INTERNAL_TEAMS`, or a workspace of your Enterprise organisation; everyone else is a customer, and so are guests of your own workspace (single- and multi-channel guests). Message events carry the author's team as `user_team`; their `team` field is usually the installing workspace, so owlbox does not use it.

## Slack's platform rules

- **Internal app.** Each company creates its own app from the manifest, in its own workspace. That keeps the higher rate limits described above. Slack's same changelog says the Marketplace is "the only appropriate channel for commercially distributing apps", including giving "customer instructions for a templated custom app that connects to your product". owlbox is software you run yourself, with no service of ours in between; if you build a hosted, paid service on top of it where customers create the app, read that changelog first, and note that Socket Mode apps are not allowed in the Marketplace ([Slack](https://docs.slack.dev/apis/events-api/comparing-http-socket-mode)).
- **Socket Mode in production.** Slack recommends HTTP endpoints for production apps. owlbox uses Socket Mode so that no inbound connection is needed, and reconnects on its own. Events sent while no connection was open may be lost, and owlbox does not fetch thread history afterwards yet; the server log says when the connection was down.
- **Rate limits.** `chat.postMessage` allows about one message per second per channel, and Slack answers `429` with a `Retry-After` header when a method is used too often ([Slack](https://docs.slack.dev/apis/web-api/rate-limits)). owlbox queues everything it posts, waits as long as Slack asks, and retries with growing pauses (up to 8 attempts), checking first whether the last attempt was posted after all.
- **Customer data.** owlbox stores the text of customer messages in its database so the inbox can show them. When someone deletes a message in Slack, owlbox erases its text too; when they edit it, owlbox keeps only the new text. What owlbox posts to Slack is written at the moment it is posted and is not kept afterwards, so no customer text waits in its queue. Treat the database and its backups as confidential.
- **No mass mentions.** Everything owlbox posts is escaped, sent with `link_names` off and without link previews, and its Block Kit text is `verbatim`, so Slack doesn't turn `@here` or a group handle in a customer's words into a ping.

## Tickets, statuses and clocks

**What becomes a ticket.** A new top-level message from a customer in a customer channel. Not: messages from your own people, from bots and apps (owlbox included), channel joins and other notices, or anything in channels that are not customer channels. A reply in a ticket's thread belongs to that ticket, including one also sent to the channel; replies in other threads are ignored. The ticket's title is the first line of the message.

**Statuses.** Open, pending (waiting on the customer) and solved. Reactions on a ticket's first message by your own people:

| Reaction | Status |
|---|---|
| ✅ `white_check_mark`, ✔️ `heavy_check_mark`, ☑️ `ballot_box_with_check` | Solved |
| ⏳ `hourglass_flowing_sand`, ⌛ `hourglass` | Pending |
| 👀 `eyes` | Open, and assigned to whoever reacted if they use the inbox and nobody else has it |

Reactions from customers (and guests) change nothing. Removing a reaction changes nothing. The ticket card in your internal channel has **Take it**, **Pending**, **Solved** and **Reopen** buttons; anyone in your organisation can press them, but only people who use the inbox can take a ticket. When a customer replies to a pending or solved ticket, it opens again.

**Clocks.** Each account can have a first-response target and a resolution target, in minutes. With business hours, only time inside them counts.

- *First response* is met by the first reply in the thread from your own people. It stops if the ticket is solved without a reply.
- *Resolution* runs while the ticket is open, pauses (keeping the time that was left) while it is pending or solved, and continues when it opens again.
- Business hours look like `Mon-Fri 09:00-17:00 Europe/Berlin` (any IANA time zone; ranges such as `Sun-Thu` or lists such as `Mon,Wed,Fri`), or `24/7`. Daylight saving changes are handled by the time zone rules built into Node.js. Hours may run through the night, such as `Sun-Thu 22:00-06:00 America/New_York` for a team that covers another continent: when the end comes before the start, it is on the next day, and each night belongs to the day it starts on (for the days listed and for holidays).
- Holidays are dates on which an account's business hours don't count, such as `2026-12-24, 2026-12-25, 2026-12-26`, in its own time zone: `owlbox update-account --account 1 --holidays "2026-12-25, 2026-12-26" --yes`, or the account's form in **Settings**. List each year's dates (at most 200); an empty value removes them. They need business hours, since a `24/7` clock never stops. A clock that is running when a holiday is added keeps its deadline; deadlines worked out afterwards skip it.
- Clocks start at the time of the Slack message. Changing an account's targets applies to new tickets. A target must fit into a year of the account's business hours (owlbox refuses one that doesn't); should a ticket's deadline still not fit, the ticket is created without it and its history says why.

**Alerts.** A sweep every few seconds marks tickets whose clock ran out and queues one alert for each missed target, in the same transaction, so each alert is queued once, even across restarts. Alerts, cards and the digest are posted at least once: if Slack posted one but its answer was lost, owlbox looks for it in the channel's recent messages before trying again, so a duplicate is unlikely but possible. Their text is written when they are posted, from the ticket as it is then. A first reply that comes late is recorded as late without an alert. The digest is queued once a day at the configured time and time zone: open, pending and late counts, yesterday's new and solved tickets, counts per account and the oldest unassigned tickets.

## The inbox

People sign in with Slack (or a one-time link) and must have been added by an admin. **Agents** see every ticket, filter, export, assign, change statuses and create issues. **Admins** also manage accounts, customer channels, people and settings, and read the audit log. Deactivating someone signs them out everywhere, deletes their API tokens and unassigns their open tickets; owlbox always keeps at least one active admin.

The CSV export (`/tickets.csv`, or `owlbox export-tickets`) follows the same filters. `since` and `until` (*Created from* and *to* in the inbox) keep the tickets created on those days and the days between, counted in the inbox's time zone, so a month's tickets are `owlbox export-tickets --status all --since 2026-11-01 --until 2026-11-30 > november.csv`. Cells that start with `=`, `+`, `-` or `@` get an apostrophe in front, and cells with a comma or semicolon are quoted, so a spreadsheet shows them instead of running them.

## Issues in GitHub and Linear

On a ticket page, choose GitHub or Linear and press **Preview** to see the exact request, title and body, or **Create issue**. The same works from the API (`createIssue`, with `dryRun`) and the CLI.

- **GitHub**: set the repository (`owner/repository`) in Settings and `GITHUB_TOKEN` on the server: a fine-grained token with *Issues: write* on that repository. owlbox first checks that the repository is private and refuses public ones, because issues carry customer messages ([GitHub REST API](https://docs.github.com/en/rest/issues/issues#create-an-issue)).
- **Linear**: set the team ID in Settings and `LINEAR_API_KEY` on the server (a personal API key; Linear expects it without "Bearer", [Linear API](https://linear.app/developers/graphql)).
- The issue body puts the account, the customer's name and their first message inside a code fence (so none of it can mention people, link anywhere or load images), and links back to the ticket. Only the new issue's link is stored.

## The API, the CLI and agents

Every page is drawn from the JSON API, and one table of operations produces [`openapi.json`](openapi.json) (also served at `/openapi.json`), the router, the CLI commands and the MCP tools.

```sh
owlbox ops                                                    # every operation
owlbox list-tickets --status open --breached true
owlbox update-ticket --ticket 12 --status solved              # a dry run
owlbox update-ticket --ticket 12 --status solved --yes
owlbox create-issue --ticket 12 --provider linear             # shows what would be sent
```

On the server, commands use the database directly as the operator. Elsewhere, create a token on your profile page and set `OWLBOX_URL` and `OWLBOX_TOKEN`; the token acts as you. Over HTTP, send `Authorization: Bearer ob_…` and add `?dryRun=true` to any change.

`owlbox mcp` is an MCP server on stdin and stdout. Its tools are the API operations except the ones that hand out secrets (sign-in links, API tokens) or answer with a file (CSV), and every tool that changes something is a dry run unless it is called with `dryRun: false`. Run locally it acts as the operator; with `OWLBOX_URL` and `OWLBOX_TOKEN`, as that token's owner. Tickets contain text written by customers, which may try to steer an agent, so admin tools (people, channels, accounts, settings) are offered only with `owlbox mcp --admin`; prefer running it with an agent's token.

## Settings

All from the environment. Every token can also be read from a file named in `NAME_FILE` (for example `SLACK_BOT_TOKEN_FILE`).

| Variable | Meaning |
|---|---|
| `OWLBOX_BASE_URL` | The address people use, such as `https://support.example.com`. Links use it, never the Host header; `https://` turns on secure cookies. Default `http://localhost:8080` |
| `OWLBOX_DATA_DIR` | Where `owlbox.db` lives (default `./data`; `/data` in the container) |
| `OWLBOX_HOST`, `OWLBOX_PORT` | Where to listen (default `127.0.0.1:8080`; `0.0.0.0:8080` in the container) |
| `OWLBOX_TRUST_PROXY` | Set to `1` behind a reverse proxy, so rate limits see each visitor's address |
| `OWLBOX_INTERNAL_TEAMS` | Extra Slack team IDs that count as your own organisation, comma-separated |
| `SLACK_BOT_TOKEN` | The app's bot token (`xoxb-…`) |
| `SLACK_APP_TOKEN` | An app-level token with `connections:write` (`xapp-…`), for Socket Mode |
| `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` | For Sign in with Slack (optional) |
| `GITHUB_TOKEN`, `LINEAR_API_KEY` | For issues from tickets (optional) |
| `OWLBOX_URL`, `OWLBOX_TOKEN` | For the CLI and the MCP server: talk to a server instead of the local database |

Without both Slack tokens the inbox still runs, but no events arrive. The alert channel, digest time, time zone, GitHub repository and Linear team are set in the inbox and kept in the database; tokens never are.

## Operations

- `owlbox backup FILE` copies the database while the server runs; `owlbox restore FILE --yes` replaces it while the server is stopped, keeping the old one next to it. Backups contain customer messages, names, hashed tokens and the server's signing key: keep them as private as the server.
- `/healthz` answers `{"status":"ok"}` while the database works; the Docker image checks it.
- One server per database: a lease in the database stops a second server (and a restore) while one runs.
- The log never contains tokens: Slack, GitHub, Linear and owlbox tokens and bearer headers are removed from every line.

## Security model

**Who can do what.** Customers never sign in; they only talk in Slack. Sign-in needs a Slack account in your own organisation that an admin added (Sign in with Slack checks the team in the ID token, and refuses everyone else), or a one-time link made on the server. Admins and agents are described above; the CLI on the server is the operator and can do anything.

**One customer can't see another's tickets.** Tickets are only shown in the inbox, to your people. owlbox posts nothing in customer channels. Cards, alerts and the digest go to one internal channel, which can't be a customer channel and can't be shared with another organisation, checked when it is chosen and again before each post. A reply or reaction counts only in the channel and thread of its own ticket.

**Events.** Socket Mode needs no request signatures: the WebSocket is opened by owlbox with your app-level token ([Slack](https://docs.slack.dev/apis/events-api/using-socket-mode)). owlbox still relies only on what it checks: the channel must be a customer channel, the thread must be one of its tickets, the person's team and guest status come from the event's `user_team` and `users.info` (anyone Slack can't describe counts as a customer, so a guest's question is never dropped and a guest can't close tickets), and button presses must come from your organisation. Malformed IDs and timestamps are dropped. Retried events are handled once.

**Escaping.** In the inbox, every value is escaped, Slack text goes through a renderer that keeps links only for http, https and mailto, and a Content-Security-Policy allows no scripts. In Slack, everything owlbox posts escapes `&`, `<` and `>` as Slack asks ([formatting](https://docs.slack.dev/messaging/formatting-message-text)), so customer text can't mention `@channel` or anyone else, link anywhere or name a channel. In issues, customer text and names are fenced. In CSV files, formulas are neutralised.

**Requests.** Every form carries a CSRF token tied to the browser and its session; requests from other sites are refused; API changes with a browser session need the token in `x-csrf-token`; JSON is required for API changes. Sessions last 14 days in `__Host-` cookies that are Secure, HttpOnly and SameSite=Lax. Sign-in links work once, for 15 minutes, and opening one only shows a button, so link scanners can't use them up. Redirects only go to paths on this server.

**Secrets.** Slack, GitHub and Linear tokens are read from the environment only, sent only in Authorization headers, never stored in the database and never logged. API tokens, sessions and sign-in links are stored only as SHA-256 hashes. The ID token from Sign in with Slack comes straight from Slack's token endpoint over TLS, so owlbox checks its claims (issuer, audience, expiry, nonce, team) but not its signature, as OpenID Connect allows for this flow.

**Limits.** Sign-in attempts are limited per IP (a whole /64 for IPv6), API calls per person, and issue creation per person. The limits live in memory and start again on restart.

**What it does not do yet.** It can't tell apart two customers from different organisations in one multi-organisation channel: the channel's account gets the ticket. Removing a customer channel stops owlbox following it, including the threads of its existing tickets. Events sent while owlbox was disconnected are not fetched afterwards.

Report vulnerabilities privately; see [SECURITY.md](SECURITY.md).

## Compared with Pylon

owlbox aims at the part of Pylon that teams supporting customers in Slack use every day. This is what exists today, and what doesn't.

| Pylon feature | owlbox |
|---|---|
| Tickets from Slack Connect channels | Yes, from customers' top-level messages; the thread is the conversation |
| Statuses and assignees | Yes: open, pending, solved; by emoji, card buttons or the inbox |
| SLAs and breach alerts | Yes: first response and resolution per account, business hours, holidays and time zones |
| Daily digest | Yes, to one internal channel |
| Web inbox | Yes, with filters, CSV export and an audit log |
| Replying to customers from the inbox | No: reply in Slack |
| Linear and GitHub issues from tickets | Yes, one-way: no status sync back |
| Jira, Asana and other issue trackers | No |
| Email, chat widget, Microsoft Teams, Discord | No: Slack only |
| Knowledge base, AI answers, triage bots | No |
| Account intelligence and CRM sync (Salesforce, HubSpot) | No |
| Custom fields, tags, ticket forms | No |
| Reports and analytics dashboards | Not yet: the CSV export has every timestamp |
| Import from Pylon | No |
| Per-agent permissions by account | No: agents see every ticket |
| Pricing | Free, self-hosted, AGPL-3.0 |

## How it is built

TypeScript on Node.js 24.15 or newer, with `node:sqlite`, Node's own `fetch` and `WebSocket`, and no runtime dependencies. `src/operations.ts` lists every API operation once; the router, `openapi.json`, the CLI and the MCP tools come from it. `src/core/` holds the rules and every SQL query (`sla.ts` is the business-hours maths); `src/slack/` holds Socket Mode, event handling, the outbox, the manifest, Sign in with Slack and the mrkdwn renderer; `src/web.ts` serves the pages, forms, sign-in and the API.

## Tests

```sh
npm ci
npm run check   # lint, typecheck, tests and build
```

The tests drive the request handler and the event handler directly, with a fake Slack that answers in Slack's documented shapes and no network: tickets only from customers' top-level messages, guests and Enterprise workspaces, replies, edits and deletions, emoji and buttons only from your own people, retried events handled once, business-hours maths across time zones, daylight saving changes and holidays, clocks that pause and resume, one alert per missed target, the digest, refusal of shared alert channels, permissions in the inbox, CSRF, sign-in links and Sign in with Slack (other organisations, forged state and nonce), escaping of Slack text and names, CSV formulas, tokens kept out of logs and the database, GitHub and Linear issues (dry runs, private repositories only), the CLI, the MCP server, Socket Mode acknowledgements and reconnects, and backups.

## Roadmap

Next: run it against a real workspace and a real Slack Connect channel, fetch thread history after a disconnect, replying from the inbox, reports, and a site with screenshots.

## License

[AGPL-3.0-only](LICENSE).
