import type { TicketJson } from "./core/tickets.ts";
import { Html, html } from "./html.ts";
import { STATUS_ENUM } from "./operations.ts";
import { renderMrkdwn } from "./slack/mrkdwn.ts";
import { clip } from "./text.ts";

// Server-rendered pages. Each one is drawn from the answers of JSON API calls; nothing here
// reads the database. Every value goes through the escaping `html` tag, and Slack text through
// the safe mrkdwn renderer. There is no JavaScript: filters are links and forms.

export interface Chrome {
    user: { id: number; name: string; role: string } | null;
    csrf: string;
    path: string;
    timeZone: string;
    now: number;
}

export interface AccountJson {
    id: number;
    name: string;
    firstResponseMinutes: number | null;
    resolutionMinutes: number | null;
    hours: string;
    holidays: string[];
    channels: number;
    openTickets: number;
}
export interface UserJson {
    id: number;
    slackUserId: string;
    name: string;
    role: string;
    active: boolean;
}
export interface ChannelJson {
    id: string;
    name: string;
    account: { id: number; name: string };
}
export interface TokenJson {
    id: number;
    label: string;
    createdAt: string;
    lastUsedAt: string | null;
}
export interface SettingsJson {
    alertChannel: string | null;
    digestTime: string | null;
    timeZone: string;
    githubRepo: string | null;
    linearTeam: string | null;
    slack: { configured: boolean; socket: string; teamId: string | null; botUserId: string | null };
    signInWithSlack: boolean;
    tokens: { github: boolean; linear: boolean };
    failedMessages: number;
}
export interface InboxData {
    tickets: TicketJson[];
    hasMore: boolean;
    filters: Record<string, string>;
    offset: number;
    accounts: AccountJson[];
    users: UserJson[];
}
export interface MessageJson {
    author: { id: string; name: string };
    internal: boolean;
    text: string;
    createdAt: string;
    editedAt: string | null;
    deleted: boolean;
}
export interface TicketPageData {
    ticket: TicketJson;
    messages: MessageJson[];
    issues: { provider: string; key: string; url: string; createdAt: string }[];
    activity: { at: string; actor: string; action: string; detail: Record<string, unknown> }[];
    mentions: Record<string, string>;
    users: UserJson[];
}
export interface AuditData {
    entries: {
        at: string;
        actor: { id: string; name: string };
        action: string;
        ticketId: number | null;
        detail: Record<string, unknown>;
    }[];
    hasMore: boolean;
}
export interface IssueAnswer {
    dryRun?: boolean;
    result?: {
        plan: {
            provider: string;
            target: string;
            title: string;
            body: string;
            request: string;
            tokenConfigured: boolean;
        };
    };
    issue?: { provider: string; key: string; url: string; title: string };
}

const STATUS_LABELS: Record<string, string> = {
    open: "Open",
    pending: "Pending",
    solved: "Solved",
};
const current = new Html('aria-current="page"');
const selected = (yes: boolean) => (yes ? new Html("selected") : "");

function when(c: Chrome, iso: string | null): string {
    if (iso === null) return "";
    return new Intl.DateTimeFormat("en-GB", {
        timeZone: c.timeZone,
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
    }).format(new Date(iso));
}

/** "3h ago", "in 20m". */
function relative(c: Chrome, iso: string): string {
    const diff = new Date(iso).getTime() - c.now;
    const m = Math.round(Math.abs(diff) / 60_000);
    const text =
        m < 60
            ? `${m}m`
            : m < 2880
              ? `${Math.floor(m / 60)}h ${m % 60}m`
              : `${Math.floor(m / 1440)}d`;
    return diff >= 0 ? `in ${text}` : `${text} ago`;
}

function layout(title: string, c: Chrome, body: Html, section = ""): string {
    const admin = c.user?.role === "admin";
    const nav = c.user
        ? html`<nav>
              <a href="/" ${section === "inbox" ? current : ""}>Inbox</a>
              ${
                  admin
                      ? html`<a href="/settings" ${section === "settings" ? current : ""}>Settings</a>
              <a href="/audit" ${section === "audit" ? current : ""}>Audit log</a>`
                      : ""
              }
          </nav>
          <div class="who"><a href="/me">${c.user.name}</a>
              <form class="inline" method="post" action="/logout">
                  <input type="hidden" name="_csrf" value="${c.csrf}">
                  <button class="quiet" type="submit">Sign out</button>
              </form></div>`
        : html`<nav></nav>`;
    return `<!doctype html>
${html`<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title} · owlbox</title>
<link rel="stylesheet" href="/static/style.css">
</head>
<body>
<header class="top"><div class="bar">
  <a class="brand" href="/">owlbox</a>
  ${nav}
</div></header>
<main>${body}</main>
</body>
</html>`}`;
}

/** A form that runs one API operation, with this browser's CSRF token. */
function opForm(
    c: Chrome,
    op: string,
    fields: Html | Html[] | string,
    button: string | Html,
    opts: { back?: string; cls?: string; quiet?: boolean } = {},
): Html {
    return html`<form method="post" action="/do" class="${opts.cls ?? ""}">
        <input type="hidden" name="_op" value="${op}">
        <input type="hidden" name="_csrf" value="${c.csrf}">
        <input type="hidden" name="_back" value="${opts.back ?? c.path}">
        ${fields}
        ${typeof button === "string" ? html`<button type="submit" class="${opts.quiet ? "quiet" : ""}">${button}</button>` : button}
    </form>`;
}

const hidden = (name: string, value: string | number) =>
    html`<input type="hidden" name="${name}" value="${String(value)}">`;

const pill = (status: string) =>
    html`<span class="status s-${status}">${STATUS_LABELS[status] ?? status}</span>`;

function clockBadge(c: Chrome, t: TicketJson): Html | string {
    if (t.breached) return html`<span class="badge late">Late</span>`;
    if (t.status !== "solved" && t.firstResponse.at === null && t.firstResponse.due)
        return html`<span class="badge">Reply ${relative(c, t.firstResponse.due)}</span>`;
    if (t.status === "open" && t.resolution.due)
        return html`<span class="badge">Solve ${relative(c, t.resolution.due)}</span>`;
    return "";
}

export function messagePage(c: Chrome, title: string, text: string, back = "/"): string {
    return layout(
        title,
        c,
        html`<h1>${title}</h1><p>${text}</p><p><a href="${back}">Continue</a></p>`,
    );
}

export function loginPage(c: Chrome, slack: boolean, next: string): string {
    return layout(
        "Sign in",
        c,
        html`<div class="card narrow stack">
            <h1>Sign in to owlbox</h1>
            ${
                slack
                    ? html`<p><a class="button" href="/auth/slack?next=${encodeURIComponent(next)}">Sign in with Slack</a></p>
                  <p class="muted small">Only people from your own Slack organisation whom an admin added can sign in.</p>`
                    : html`<p>Sign in with Slack is not set up on this server (it needs SLACK_CLIENT_ID, SLACK_CLIENT_SECRET and an https:// address).</p>`
            }
            <p class="muted small">Setting up, or locked out? On the server, run
            <code>owlbox create-login-link --slack-user U0123ABCD --yes</code> for a one-time link.</p>
        </div>`,
    );
}

export function linkPage(c: Chrome, token: string, valid: boolean): string {
    if (!valid)
        return messagePage(
            c,
            "Link expired",
            "This sign-in link has expired or was already used. Ask for a new one.",
            "/login",
        );
    return layout(
        "Sign in",
        c,
        html`<div class="card narrow stack"><h1>Sign in to owlbox</h1>
        <form method="post" action="/auth/link">
            <input type="hidden" name="_csrf" value="${c.csrf}">
            <input type="hidden" name="token" value="${token}">
            <button type="submit">Sign in</button>
        </form>
        <p class="muted small">The link works once and expires 15 minutes after it was made.</p></div>`,
    );
}

function query(filters: Record<string, string>, extra: Record<string, string> = {}): string {
    const q = new URLSearchParams({ ...filters, ...extra });
    const s = q.toString();
    return s ? `?${s}` : "";
}

export function inboxPage(c: Chrome, d: InboxData): string {
    const f = d.filters;
    const status = f.status ?? "active";
    const assignee = f.assignee ?? "";
    const filterForm = html`<form class="filters" method="get" action="/">
        <label>Account <select name="account">
            <option value="">All</option>
            ${d.accounts.map((a) => html`<option value="${a.id}" ${selected(f.account === String(a.id))}>${a.name}</option>`)}
        </select></label>
        <label>Status <select name="status">
            ${[
                ["active", "Open and pending"],
                ...STATUS_ENUM.map((s) => [s, STATUS_LABELS[s] as string]),
                ["all", "All"],
            ].map(
                ([value, label]) =>
                    html`<option value="${value}" ${selected(status === value)}>${label}</option>`,
            )}
        </select></label>
        <label>Assignee <select name="assignee">
            <option value="">Anyone</option>
            <option value="me" ${selected(assignee === "me")}>Me</option>
            <option value="none" ${selected(assignee === "none")}>Nobody</option>
            ${d.users.filter((u) => u.active).map((u) => html`<option value="${u.id}" ${selected(assignee === String(u.id))}>${u.name}</option>`)}
        </select></label>
        <label>Search <input type="search" name="q" value="${f.q ?? ""}" maxlength="200"></label>
        <label>Created from <input type="date" name="since" value="${f.since ?? ""}"></label>
        <label>to <input type="date" name="until" value="${f.until ?? ""}"></label>
        <label class="check"><input type="checkbox" name="breached" value="true" ${f.breached === "true" ? new Html("checked") : ""}> Late only</label>
        <button type="submit">Filter</button>
    </form>`;
    const rows = d.tickets.map(
        (t) => html`<li>
            <div class="t-main">
                <a class="title" href="/tickets/${t.id}">${t.title}</a>
                <div class="meta"><span>#${t.id}</span><span>${t.account.name}</span><span>${t.requester.name}</span><span title="${when(c, t.createdAt)}">${relative(c, t.createdAt)}</span></div>
            </div>
            <div class="t-side">${pill(t.status)} ${clockBadge(c, t)}<span class="muted small">${t.assignee?.name ?? "Unassigned"}</span></div>
        </li>`,
    );
    const pager = html`<p class="pager">
        ${d.offset > 0 ? html`<a href="/${query(f, { offset: String(Math.max(0, d.offset - 50)) })}">Newer</a>` : ""}
        ${d.hasMore ? html`<a href="/${query(f, { offset: String(d.offset + 50) })}">Older</a>` : ""}
    </p>`;
    return layout(
        "Inbox",
        c,
        html`<div class="head"><h1>Inbox</h1><a href="/tickets.csv${query(f)}">Export CSV</a></div>
        ${filterForm}
        ${rows.length ? html`<ul class="tickets">${rows}</ul>` : html`<p class="empty card">No tickets match.</p>`}
        ${pager}`,
        "inbox",
    );
}

function clockRows(c: Chrome, t: TicketJson): Html {
    const fr = t.firstResponse;
    const first = fr.at
        ? html`answered ${when(c, fr.at)}${fr.breached ? html` <span class="badge late">late</span>` : ""}`
        : fr.due
          ? t.status === "solved"
              ? "solved without a reply"
              : html`due ${when(c, fr.due)} (${relative(c, fr.due)})${fr.breached ? html` <span class="badge late">late</span>` : ""}`
          : "no target";
    const r = t.resolution;
    const resolution =
        t.status === "solved"
            ? html`solved ${when(c, t.solvedAt)}${r.breached ? html` <span class="badge late">late</span>` : ""}`
            : r.due
              ? html`due ${when(c, r.due)} (${relative(c, r.due)})${r.breached ? html` <span class="badge late">late</span>` : ""}`
              : r.pausedWithMinutesLeft !== null
                ? html`paused while pending, ${r.pausedWithMinutesLeft} business minutes left${r.breached ? html` <span class="badge late">late</span>` : ""}`
                : r.breached
                  ? html`<span class="badge late">late</span>`
                  : "no target";
    return html`<dl class="clocks"><dt>First response</dt><dd>${first}</dd><dt>Resolution</dt><dd>${resolution}</dd></dl>`;
}

export function ticketPage(c: Chrome, d: TicketPageData): string {
    const t = d.ticket;
    const names = (id: string) => d.mentions[id] ?? null;
    const back = `/tickets/${t.id}`;
    const statusButtons = STATUS_ENUM.filter((s) => s !== t.status).map((s) =>
        opForm(
            c,
            "updateTicket",
            [hidden("ticket", t.id), hidden("status", s)],
            s === "open" ? "Reopen" : `Mark ${s}`,
            { back, cls: "inline" },
        ),
    );
    const assignForm = opForm(
        c,
        "updateTicket",
        [
            hidden("ticket", t.id),
            html`<label>Assignee <select name="assignee">
                <option value="none" ${selected(t.assignee === null)}>Nobody</option>
                ${d.users.filter((u) => u.active).map((u) => html`<option value="${u.id}" ${selected(t.assignee?.id === u.id)}>${u.name}</option>`)}
            </select></label>`,
        ],
        "Assign",
        { back, cls: "row" },
    );
    const issueForm = opForm(
        c,
        "createIssue",
        [
            hidden("ticket", t.id),
            html`<label>Issue in <select name="provider"><option value="github">GitHub</option><option value="linear">Linear</option></select></label>
            <label>Title <input type="text" name="title" maxlength="200" placeholder="${clip(`${t.account.name}: ${t.title}`, 200)}"></label>`,
        ],
        html`<div class="buttons"><button type="submit" name="dryRun" value="true">Preview</button>
            <button type="submit" name="dryRun" value="false" class="secondary">Create issue</button></div>`,
        { back },
    );
    const messages = d.messages.map(
        (m) => html`<article class="msg ${m.internal ? "team" : "customer"}">
            <header><strong>${m.author.name}</strong> <span class="badge">${m.internal ? "your team" : "customer"}</span>
            <span class="muted small">${when(c, m.createdAt)}${m.editedAt ? " · edited" : ""}</span></header>
            ${m.deleted ? html`<p class="muted"><em>This message was deleted.</em></p>` : html`<div class="prose">${new Html(renderMrkdwn(m.text, names))}</div>`}
        </article>`,
    );
    return layout(
        `#${t.id} ${t.title}`,
        c,
        html`<p class="small"><a href="/">Inbox</a></p>
        <h1>${t.title}</h1>
        <div class="meta"><span>#${t.id}</span><span>${t.account.name}</span><span>#${t.channel.name || t.channel.id}</span><span>from ${t.requester.name}</span><span>${when(c, t.createdAt)}</span>${pill(t.status)}</div>
        <div class="ticket-grid">
            <section class="thread stack">${messages}</section>
            <aside class="stack">
                <div class="card stack">${clockRows(c, t)}<div class="buttons">${statusButtons}</div>${assignForm}</div>
                <div class="card stack"><h2>Issue</h2>
                    ${d.issues.map((i) => html`<p><a href="${i.url}" rel="noopener noreferrer">${i.provider} ${i.key}</a></p>`)}
                    ${issueForm}</div>
                <div class="card"><h2>Activity</h2><ul class="activity">
                    ${d.activity.map((a) => html`<li><span class="muted small">${when(c, a.at)}</span> ${a.actor}: ${describe(a.action, a.detail)}</li>`)}
                </ul></div>
            </aside>
        </div>`,
        "inbox",
    );
}

function describe(action: string, d: Record<string, unknown>): string {
    switch (action) {
        case "ticket.created":
            return "asked";
        case "ticket.status":
            return `${String(d.from)} → ${String(d.to)}${d.reason ? ` (${String(d.reason)})` : ""}`;
        case "ticket.assigned":
            return d.to === null ? "unassigned" : `assigned to ${String(d.name ?? d.to)}`;
        case "ticket.breached":
            return d.clock === "first_response" ? "first response is late" : "resolution is late";
        case "ticket.issue_created":
            return `created ${String(d.provider)} issue ${String(d.key)}`;
        case "ticket.message_deleted":
            return "deleted the first message";
        case "ticket.clock_failed":
            return `the ${String(d.clock)} target does not fit the business hours; no deadline`;
        default:
            return action;
    }
}

export function issuePage(c: Chrome, a: IssueAnswer, back: string): string {
    if (a.issue)
        return layout(
            "Issue created",
            c,
            html`<h1>Issue created</h1><p><a href="${a.issue.url}" rel="noopener noreferrer">${a.issue.provider} ${a.issue.key}: ${a.issue.title}</a></p><p><a href="${back}">Back to the ticket</a></p>`,
        );
    const p = a.result?.plan;
    if (!p) return messagePage(c, "Nothing to show", "", back);
    return layout(
        "Issue preview",
        c,
        html`<h1>Preview: nothing was sent</h1>
        <dl class="clocks"><dt>Request</dt><dd><code>${p.request}</code></dd><dt>Title</dt><dd>${p.title}</dd>
        <dt>Token</dt><dd>${p.tokenConfigured ? "set on the server" : html`<span class="badge late">not set</span> (${p.provider === "github" ? "GITHUB_TOKEN" : "LINEAR_API_KEY"})`}</dd></dl>
        <pre class="body">${p.body}</pre>
        <p><a href="${back}">Back to the ticket</a></p>`,
    );
}

export function tokenPage(c: Chrome, token: string): string {
    return layout(
        "New API token",
        c,
        html`<h1>New API token</h1><p>Copy it now: it is shown only once.</p><p class="secret">${token}</p><p><a href="/me">Done</a></p>`,
    );
}

export function profilePage(c: Chrome, tokens: TokenJson[]): string {
    return layout(
        "You",
        c,
        html`<h1>${c.user?.name ?? ""}</h1><p class="muted">${c.user?.role ?? ""}</p>
        <h2>API tokens</h2>
        <p class="muted small">A token acts as you, for the owlbox CLI, scripts and the MCP server.</p>
        ${
            tokens.length
                ? html`<table><tr><th>Label</th><th>Created</th><th>Last used</th><th></th></tr>
            ${tokens.map(
                (
                    t,
                ) => html`<tr><td>${t.label}</td><td>${when(c, t.createdAt)}</td><td>${when(c, t.lastUsedAt) || "never"}</td>
                <td>${opForm(c, "revokeApiToken", hidden("token", t.id), "Revoke", { quiet: true })}</td></tr>`,
            )}</table>`
                : html`<p class="muted">No tokens.</p>`
        }
        ${opForm(c, "createApiToken", html`<label>Label <input type="text" name="label" maxlength="60" required></label>`, "Create token", { cls: "row" })}`,
    );
}

export interface SettingsData {
    settings: SettingsJson;
    accounts: AccountJson[];
    channels: ChannelJson[];
    users: UserJson[];
}

const field = (
    label: string,
    name: string,
    value: string | number | null,
    extra: Html | string = "",
) =>
    html`<label>${label} <input type="text" name="${name}" value="${value === null ? "" : String(value)}" ${extra}></label>`;

export function settingsPage(c: Chrome, d: SettingsData): string {
    const s = d.settings;
    const back = "/settings";
    const accountFields = (a: AccountJson | null) => [
        field("Name", "name", a?.name ?? "", new Html('maxlength="80" required')),
        field(
            "First response (minutes)",
            "firstResponseMinutes",
            a?.firstResponseMinutes ?? null,
            new Html('inputmode="numeric"'),
        ),
        field(
            "Resolution (minutes)",
            "resolutionMinutes",
            a?.resolutionMinutes ?? null,
            new Html('inputmode="numeric"'),
        ),
        field(
            "Business hours",
            "hours",
            a?.hours ?? "24/7",
            new Html('placeholder="Mon-Fri 09:00-17:00 Europe/Berlin"'),
        ),
        field(
            "Holidays",
            "holidays",
            a ? a.holidays.join(", ") : "",
            new Html('placeholder="2026-12-25, 2026-12-26"'),
        ),
    ];
    return layout(
        "Settings",
        c,
        html`<h1>Settings</h1>
        <section class="card stack"><h2>Slack</h2>
            <p>${s.slack.configured ? html`Connected to workspace <code>${s.slack.teamId ?? "?"}</code> as <code>${s.slack.botUserId ?? "?"}</code>. Socket Mode: ${s.slack.socket}.` : "Not configured: set SLACK_BOT_TOKEN and SLACK_APP_TOKEN on the server."}</p>
            ${s.failedMessages > 0 ? html`<p class="badge late">${s.failedMessages} messages could not be posted to Slack; see the server log.</p>` : ""}
            ${opForm(
                c,
                "updateSettings",
                [
                    field(
                        "Internal alert channel (ID)",
                        "alertChannel",
                        s.alertChannel,
                        new Html('placeholder="C0123ABCD"'),
                    ),
                    field(
                        "Daily digest at",
                        "digestTime",
                        s.digestTime,
                        new Html('placeholder="09:00"'),
                    ),
                    field("Time zone", "timeZone", s.timeZone),
                    field(
                        "GitHub repository",
                        "githubRepo",
                        s.githubRepo,
                        new Html('placeholder="owner/repository"'),
                    ),
                    field("Linear team ID", "linearTeam", s.linearTeam),
                ],
                "Save",
                { back, cls: "grid-form" },
            )}
            <p class="muted small">Tokens on the server: GitHub ${s.tokens.github ? "set" : "not set"}, Linear ${s.tokens.linear ? "set" : "not set"}. Sign in with Slack: ${s.signInWithSlack ? "on" : "off"}.</p>
            ${opForm(c, "sendDigest", "", "Post the digest now", { back, quiet: true })}
        </section>
        <section class="card stack"><h2>Accounts</h2>
            <p class="muted small">Targets are business minutes when the account has business hours. Changes apply to new tickets.</p>
            ${
                d.accounts.length
                    ? html`<table><tr><th>Account</th><th>First response</th><th>Resolution</th><th>Hours</th><th>Channels</th><th>Open</th></tr>
                ${d.accounts.map(
                    (a) => html`<tr><td><details><summary>${a.name}</summary>
                    ${opForm(c, "updateAccount", [hidden("account", a.id), ...accountFields(a)], "Save", { back, cls: "grid-form" })}</details></td>
                    <td>${a.firstResponseMinutes ?? "none"}</td><td>${a.resolutionMinutes ?? "none"}</td><td>${a.hours}${a.holidays.length ? `, ${a.holidays.length} ${a.holidays.length === 1 ? "holiday" : "holidays"}` : ""}</td><td>${a.channels}</td><td>${a.openTickets}</td></tr>`,
                )}</table>`
                    : html`<p class="muted">No accounts yet.</p>`
            }
            <details><summary>Add an account</summary>${opForm(c, "createAccount", accountFields(null), "Add account", { back, cls: "grid-form" })}</details>
        </section>
        <section class="card stack"><h2>Customer channels</h2>
            ${
                d.channels.length
                    ? html`<table><tr><th>Channel</th><th>Account</th><th></th></tr>
                ${d.channels.map(
                    (
                        ch,
                    ) => html`<tr><td>#${ch.name || ch.id} <code class="small">${ch.id}</code></td><td>${ch.account.name}</td>
                    <td>${opForm(c, "removeChannel", hidden("channel", ch.id), "Remove", { back, quiet: true })}</td></tr>`,
                )}</table>`
                    : html`<p class="muted">No customer channels yet.</p>`
            }
            ${
                d.accounts.length
                    ? opForm(
                          c,
                          "addChannel",
                          [
                              field(
                                  "Channel ID",
                                  "channel",
                                  "",
                                  new Html('placeholder="C0123ABCD" required'),
                              ),
                              html`<label>Account <select name="account">${d.accounts.map((a) => html`<option value="${a.id}">${a.name}</option>`)}</select></label>`,
                          ],
                          "Add channel",
                          { back, cls: "row" },
                      )
                    : ""
            }
        </section>
        <section class="card stack"><h2>People</h2>
            <table><tr><th>Name</th><th>Member ID</th><th>Role</th><th></th></tr>
            ${d.users.map(
                (
                    u,
                ) => html`<tr class="${u.active ? "" : "muted"}"><td>${u.name}</td><td><code>${u.slackUserId}</code></td><td>${u.active ? u.role : "deactivated"}</td>
                <td class="buttons">${
                    u.active
                        ? [
                              opForm(
                                  c,
                                  "updateUser",
                                  [
                                      hidden("user", u.id),
                                      hidden("role", u.role === "admin" ? "agent" : "admin"),
                                  ],
                                  u.role === "admin" ? "Make agent" : "Make admin",
                                  { back, quiet: true, cls: "inline" },
                              ),
                              opForm(
                                  c,
                                  "updateUser",
                                  [hidden("user", u.id), hidden("active", "false")],
                                  "Deactivate",
                                  { back, quiet: true, cls: "inline" },
                              ),
                          ]
                        : opForm(
                              c,
                              "updateUser",
                              [hidden("user", u.id), hidden("active", "true")],
                              "Reactivate",
                              { back, quiet: true, cls: "inline" },
                          )
                }</td></tr>`,
            )}
            </table>
            ${opForm(
                c,
                "addUser",
                [
                    field(
                        "Slack member ID",
                        "slackUser",
                        "",
                        new Html('placeholder="U0123ABCD" required'),
                    ),
                    html`<label>Role <select name="role"><option value="agent">Agent</option><option value="admin">Admin</option></select></label>`,
                ],
                "Add person",
                { back, cls: "row" },
            )}
        </section>`,
        "settings",
    );
}

export function auditPage(c: Chrome, d: AuditData, offset: number): string {
    return layout(
        "Audit log",
        c,
        html`<h1>Audit log</h1>
        <table class="audit"><tr><th>When</th><th>Who</th><th>What</th><th>Ticket</th><th>Detail</th></tr>
        ${d.entries.map(
            (e) => html`<tr><td>${when(c, e.at)}</td><td>${e.actor.name}</td><td>${e.action}</td>
            <td>${e.ticketId === null ? "" : html`<a href="/tickets/${e.ticketId}">#${e.ticketId}</a>`}</td>
            <td><code class="small">${clip(JSON.stringify(e.detail), 300)}</code></td></tr>`,
        )}
        </table>
        <p class="pager">${offset > 0 ? html`<a href="/audit?offset=${Math.max(0, offset - 100)}">Newer</a>` : ""}
        ${d.hasMore ? html`<a href="/audit?offset=${offset + 100}">Older</a>` : ""}</p>`,
        "audit",
    );
}
