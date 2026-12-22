import { csv } from "../csv.ts";
import { ApiError, badRequest, notFound } from "../errors.ts";
import { plainText } from "../slack/mrkdwn.ts";
import { cleanLine, clip } from "../text.ts";
import { queueCard } from "./alerts.ts";
import {
    type Actor,
    activeUser,
    actorOf,
    audit,
    type Ctx,
    iso,
    type P,
    requireUser,
    SYSTEM,
    timeZone,
    type Viewer,
} from "./context.ts";
import { names } from "./people.ts";
import {
    addBusinessTime,
    businessTimeBetween,
    type Hours,
    HoursError,
    MINUTE,
    parseHours,
    zonedTime,
} from "./sla.ts";

export const STATUSES = ["open", "pending", "solved"] as const;
export type Status = (typeof STATUSES)[number];

export interface AccountRow {
    id: number;
    name: string;
    first_response_minutes: number | null;
    resolution_minutes: number | null;
    hours: string | null;
    /** Dates such as 2026-12-25, comma-separated, on which the business hours don't count. */
    holidays: string | null;
    created_at: number;
}

export interface TicketRow {
    id: number;
    account_id: number;
    channel_id: string;
    ts: string;
    requester_id: string;
    title: string;
    status: Status;
    assignee_id: number | null;
    created_at: number;
    updated_at: number;
    first_response_at: number | null;
    first_response_due: number | null;
    first_breached_at: number | null;
    resolution_due: number | null;
    resolution_left: number | null;
    resolution_breached_at: number | null;
    solved_at: number | null;
    card_channel: string | null;
    card_ts: string | null;
}

/** A Slack message as owlbox stores it, after the author was found to be staff or customer. */
export interface Incoming {
    channel: string;
    ts: string;
    user: string;
    internal: boolean;
    text: string;
}

const MAX_TEXT = 40_000;

/** Slack's message timestamps ("1733920000.000200") are seconds since 1970. */
export const tsToMs = (ts: string) => Math.round(Number(ts) * 1000);

export function accountHours(a: Pick<AccountRow, "hours" | "holidays">): Hours | null {
    const h = a.hours ? parseHours(a.hours) : null;
    return h && a.holidays ? { ...h, holidays: new Set(a.holidays.split(",")) } : h;
}

/** A deadline, or null when the hours can't hold it; the ticket is flagged, never lost. */
function deadline(start: number, duration: number, hours: Hours | null): number | null {
    try {
        return addBusinessTime(start, duration, hours);
    } catch (err) {
        if (err instanceof HoursError) return null;
        throw err;
    }
}

function flagClock(ctx: Ctx, ticketId: number, clock: string): void {
    audit(ctx, SYSTEM, "ticket.clock_failed", ticketId, { clock });
    ctx.log(
        `ticket ${ticketId}: the ${clock} target does not fit the account's business hours; it has no deadline`,
    );
}

export function accountById(ctx: Ctx, id: number): AccountRow | null {
    return ctx.db.get<AccountRow>("SELECT * FROM accounts WHERE id = $id", { id }) ?? null;
}

export function ticketById(ctx: Ctx, id: number): TicketRow | null {
    return ctx.db.get<TicketRow>("SELECT * FROM tickets WHERE id = $id", { id }) ?? null;
}

/** The ticket whose thread this is. Both the channel and the thread must match. */
export function ticketByThread(ctx: Ctx, channel: string, ts: string): TicketRow | null {
    return (
        ctx.db.get<TicketRow>("SELECT * FROM tickets WHERE channel_id = $c AND ts = $ts", {
            c: channel,
            ts,
        }) ?? null
    );
}

function titleOf(ctx: Ctx, text: string): string {
    const first = plainText(text, names(ctx))
        .split("\n")
        .map(cleanLine)
        .find((l) => l !== "");
    return clip(first ?? "(no text)", 140);
}

function touch(ctx: Ctx, id: number): void {
    ctx.db.run("UPDATE tickets SET updated_at = $now WHERE id = $id", { id, now: ctx.now() });
}

/** A customer's new top-level message becomes a ticket; null if it already is one. */
export function openTicket(ctx: Ctx, account: AccountRow, m: Incoming): TicketRow | null {
    const at = tsToMs(m.ts);
    let hours: Hours | null = null;
    let hoursOk = true;
    try {
        hours = accountHours(account);
    } catch (err) {
        if (!(err instanceof HoursError)) throw err;
        hoursOk = false;
    }
    const due = (minutes: number | null) =>
        minutes === null || !hoursOk ? null : deadline(at, minutes * MINUTE, hours);
    const frd = due(account.first_response_minutes);
    const rd = due(account.resolution_minutes);
    const r = ctx.db.run(
        `INSERT OR IGNORE INTO tickets (account_id, channel_id, ts, requester_id, title, created_at,
           updated_at, first_response_due, resolution_due)
         VALUES ($a, $c, $ts, $u, $title, $at, $now, $frd, $rd)`,
        {
            a: account.id,
            c: m.channel,
            ts: m.ts,
            u: m.user,
            title: titleOf(ctx, m.text),
            at,
            now: ctx.now(),
            frd,
            rd,
        },
    );
    if (r.changes === 0) return null;
    insertMessage(ctx, r.id, m);
    if (account.first_response_minutes !== null && frd === null)
        flagClock(ctx, r.id, "first response");
    if (account.resolution_minutes !== null && rd === null) flagClock(ctx, r.id, "resolution");
    audit(
        ctx,
        { id: `slack:${m.user}`, name: names(ctx)(m.user) ?? m.user },
        "ticket.created",
        r.id,
        {
            channel: m.channel,
            ts: m.ts,
        },
    );
    queueCard(ctx, r.id);
    return ticketById(ctx, r.id);
}

function insertMessage(ctx: Ctx, ticketId: number, m: Incoming): boolean {
    return (
        ctx.db.run(
            `INSERT OR IGNORE INTO messages (ticket_id, channel_id, ts, author_id, internal, text, created_at)
             VALUES ($t, $c, $ts, $u, $i, $text, $at)`,
            {
                t: ticketId,
                c: m.channel,
                ts: m.ts,
                u: m.user,
                i: m.internal ? 1 : 0,
                text: m.text.slice(0, MAX_TEXT),
                at: tsToMs(m.ts),
            },
        ).changes === 1
    );
}

/**
 * A reply in a ticket's thread. Your team's first reply stops the first-response clock; a
 * customer's reply to a pending or solved ticket opens it again.
 */
export function addReply(ctx: Ctx, t: TicketRow, m: Incoming): boolean {
    if (!insertMessage(ctx, t.id, m)) return false;
    const at = tsToMs(m.ts);
    if (m.internal && t.first_response_at === null) {
        const late =
            t.first_response_due !== null &&
            at > t.first_response_due &&
            t.first_breached_at === null;
        ctx.db.run(
            `UPDATE tickets SET first_response_at = $at,
               first_breached_at = CASE WHEN $late THEN first_response_due ELSE first_breached_at END
             WHERE id = $id`,
            { id: t.id, at, late: late ? 1 : 0 },
        );
        queueCard(ctx, t.id);
    }
    if (!m.internal && t.status !== "open") {
        setStatus(
            ctx,
            t,
            "open",
            { id: `slack:${m.user}`, name: names(ctx)(m.user) ?? m.user },
            "the customer replied",
        );
    }
    touch(ctx, t.id);
    return true;
}

/**
 * An edited message: the inbox shows what the thread shows now. Slack also reports changes
 * that leave the text alone (a parent message gaining replies); those change nothing.
 */
export function editMessage(ctx: Ctx, channel: string, ts: string, text: string): boolean {
    const r = ctx.db.run(
        `UPDATE messages SET text = $text, edited_at = $now
         WHERE channel_id = $c AND ts = $ts AND deleted_at IS NULL AND text <> $text`,
        { c: channel, ts, text: text.slice(0, MAX_TEXT), now: ctx.now() },
    );
    if (r.changes === 0) return false;
    const t = ticketByThread(ctx, channel, ts);
    if (t) {
        ctx.db.run("UPDATE tickets SET title = $title WHERE id = $id", {
            id: t.id,
            title: titleOf(ctx, text),
        });
        queueCard(ctx, t.id);
    }
    return true;
}

/** A deleted message: its text is erased here too. A ticket whose first message goes stays open. */
export function deleteMessage(ctx: Ctx, channel: string, ts: string): boolean {
    const r = ctx.db.run(
        `UPDATE messages SET text = '', deleted_at = $now
         WHERE channel_id = $c AND ts = $ts AND deleted_at IS NULL`,
        { c: channel, ts, now: ctx.now() },
    );
    if (r.changes === 0) return false;
    const t = ticketByThread(ctx, channel, ts);
    if (t) {
        ctx.db.run("UPDATE tickets SET title = '(message deleted)' WHERE id = $id", { id: t.id });
        audit(ctx, { id: "slack", name: "Slack" }, "ticket.message_deleted", t.id);
        queueCard(ctx, t.id);
    }
    return true;
}

/**
 * Moves a ticket to another status. Leaving "open" pauses the resolution clock and keeps the
 * business time that was left; coming back to "open" starts it again from now.
 */
export function setStatus(
    ctx: Ctx,
    t: TicketRow,
    to: Status,
    actor: Actor,
    reason?: string,
): boolean {
    if (t.status === to) return false;
    const now = ctx.now();
    const account = accountById(ctx, t.account_id) as AccountRow;
    const hours = accountHours(account);
    let due = t.resolution_due;
    let left = t.resolution_left;
    let breached = t.resolution_breached_at;
    if (t.status === "open" && due !== null) {
        if (due <= now && breached === null) breached = due;
        left = businessTimeBetween(now, due, hours);
        due = null;
    } else if (to === "open" && left !== null) {
        due = deadline(now, left, hours);
        if (due === null) flagClock(ctx, t.id, "resolution");
        left = null;
    }
    ctx.db.run(
        `UPDATE tickets SET status = $to, resolution_due = $due, resolution_left = $left,
           resolution_breached_at = $breached, solved_at = $solved, updated_at = $now
         WHERE id = $id`,
        {
            id: t.id,
            to,
            due,
            left,
            breached,
            solved: to === "solved" ? now : null,
            now,
        },
    );
    audit(ctx, actor, "ticket.status", t.id, { from: t.status, to, ...(reason ? { reason } : {}) });
    queueCard(ctx, t.id);
    Object.assign(t, { status: to, resolution_due: due, resolution_left: left });
    return true;
}

export function assign(ctx: Ctx, t: TicketRow, userId: number | null, actor: Actor): boolean {
    if (t.assignee_id === userId) return false;
    ctx.db.run("UPDATE tickets SET assignee_id = $u, updated_at = $now WHERE id = $id", {
        id: t.id,
        u: userId,
        now: ctx.now(),
    });
    const name =
        userId === null
            ? null
            : (ctx.db.get<{ name: string }>("SELECT name FROM users WHERE id = $id", { id: userId })
                  ?.name ?? null);
    audit(ctx, actor, "ticket.assigned", t.id, { from: t.assignee_id, to: userId, name });
    queueCard(ctx, t.id);
    t.assignee_id = userId;
    return true;
}

// --- reading -------------------------------------------------------------------------------

interface ListedRow extends TicketRow {
    account_name: string;
    channel_name: string | null;
    assignee_name: string | null;
    requester_name: string | null;
}

const LIST_SQL = `SELECT t.*, a.name AS account_name, c.name AS channel_name,
       u.name AS assignee_name, p.name AS requester_name
  FROM tickets t
  JOIN accounts a ON a.id = t.account_id
  LEFT JOIN channels c ON c.id = t.channel_id
  LEFT JOIN users u ON u.id = t.assignee_id
  LEFT JOIN people p ON p.slack_user_id = t.requester_id`;

const BREACHED = `(t.first_breached_at IS NOT NULL OR t.resolution_breached_at IS NOT NULL
   OR (t.first_response_at IS NULL AND t.status <> 'solved' AND t.first_response_due <= $now)
   OR (t.status = 'open' AND t.resolution_due <= $now))`;

function breachedNow(t: TicketRow, now: number): boolean {
    return (
        t.first_breached_at !== null ||
        t.resolution_breached_at !== null ||
        (t.first_response_at === null &&
            t.status !== "solved" &&
            t.first_response_due !== null &&
            t.first_response_due <= now) ||
        (t.status === "open" && t.resolution_due !== null && t.resolution_due <= now)
    );
}

export function ticketJson(ctx: Ctx, t: ListedRow) {
    const now = ctx.now();
    return {
        id: t.id,
        url: `${ctx.baseUrl}/tickets/${t.id}`,
        title: t.title,
        status: t.status,
        account: { id: t.account_id, name: t.account_name },
        channel: { id: t.channel_id, name: t.channel_name ?? "" },
        slackTs: t.ts,
        requester: { id: t.requester_id, name: t.requester_name ?? t.requester_id },
        assignee:
            t.assignee_id === null ? null : { id: t.assignee_id, name: t.assignee_name ?? "" },
        createdAt: iso(t.created_at) as string,
        updatedAt: iso(t.updated_at) as string,
        solvedAt: iso(t.solved_at),
        firstResponse: {
            due: iso(t.first_response_due),
            at: iso(t.first_response_at),
            breached:
                t.first_breached_at !== null ||
                (t.first_response_at === null &&
                    t.status !== "solved" &&
                    t.first_response_due !== null &&
                    t.first_response_due <= now),
        },
        resolution: {
            due: iso(t.resolution_due),
            pausedWithMinutesLeft:
                t.resolution_left === null ? null : Math.floor(t.resolution_left / MINUTE),
            breached:
                t.resolution_breached_at !== null ||
                (t.status === "open" && t.resolution_due !== null && t.resolution_due <= now),
        },
        breached: breachedNow(t, now),
    };
}

export type TicketJson = ReturnType<typeof ticketJson>;

function listed(ctx: Ctx, id: number): ListedRow | null {
    return ctx.db.get<ListedRow>(`${LIST_SQL} WHERE t.id = $id`, { id }) ?? null;
}

/** The start of a day such as 2026-11-30, `days` later, in the inbox's time zone. */
function dayStart(ctx: Ctx, field: string, value: unknown, days: number): number {
    const text = String(value);
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    const [y, mo, d] = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
    if (m === null || new Date(Date.UTC(y, mo - 1, d)).toISOString().slice(0, 10) !== text)
        throw badRequest(`${field} must be a date such as 2026-11-30`);
    return zonedTime(y, mo, d + days, 0, timeZone(ctx));
}

function filters(ctx: Ctx, v: Viewer, p: P) {
    const where: string[] = [];
    const params: Record<string, string | number> = {};
    if (p.account !== undefined) {
        where.push("t.account_id = $account");
        params.account = Number(p.account);
    }
    const status = String(p.status ?? "active");
    if (status === "active") where.push("t.status IN ('open', 'pending')");
    else if (status !== "all") {
        where.push("t.status = $status");
        params.status = status;
    }
    if (p.assignee !== undefined) {
        const a = String(p.assignee);
        if (a === "none") where.push("t.assignee_id IS NULL");
        else {
            const id = a === "me" ? requireUser(v).id : Number(a);
            if (!Number.isSafeInteger(id))
                throw badRequest("assignee must be me, none or a person's ID");
            where.push("t.assignee_id = $assignee");
            params.assignee = id;
        }
    }
    if (p.breached === true) {
        where.push(BREACHED);
        params.now = ctx.now();
    }
    if (typeof p.q === "string" && p.q.trim() !== "") {
        where.push("t.title LIKE $q ESCAPE '\\'");
        params.q = `%${p.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    }
    const since = p.since === undefined ? null : dayStart(ctx, "since", p.since, 0);
    const until = p.until === undefined ? null : dayStart(ctx, "until", p.until, 1);
    if (since !== null && until !== null && until <= since)
        throw badRequest("until must not be before since");
    if (since !== null) {
        where.push("t.created_at >= $since");
        params.since = since;
    }
    if (until !== null) {
        where.push("t.created_at < $until");
        params.until = until;
    }
    return { sql: where.length ? ` WHERE ${where.join(" AND ")}` : "", params };
}

export function listTickets(ctx: Ctx, v: Viewer, p: P) {
    const { sql, params } = filters(ctx, v, p);
    const limit = Number(p.limit ?? 50);
    const offset = Number(p.offset ?? 0);
    const rows = ctx.db.all<ListedRow>(
        `${LIST_SQL}${sql} ORDER BY t.created_at DESC, t.id DESC LIMIT $limit OFFSET $offset`,
        { ...params, limit: limit + 1, offset },
    );
    return {
        tickets: rows.slice(0, limit).map((t) => ticketJson(ctx, t)),
        hasMore: rows.length > limit,
    };
}

/** Every ticket that matches the filters, as CSV (at most 50,000 rows). */
export function exportTickets(ctx: Ctx, v: Viewer, p: P) {
    const { sql, params } = filters(ctx, v, p);
    const rows = ctx.db.all<ListedRow>(`${LIST_SQL}${sql} ORDER BY t.id LIMIT 50000`, params);
    return {
        csv: csv(
            [
                "id",
                "account",
                "channel",
                "status",
                "assignee",
                "requester",
                "title",
                "created_at",
                "first_response_due",
                "first_response_at",
                "first_response_breached",
                "resolution_breached",
                "solved_at",
                "url",
            ],
            rows.map((t) => {
                const j = ticketJson(ctx, t);
                return [
                    j.id,
                    j.account.name,
                    j.channel.name || j.channel.id,
                    j.status,
                    j.assignee?.name ?? "",
                    j.requester.name,
                    j.title,
                    j.createdAt,
                    j.firstResponse.due,
                    j.firstResponse.at,
                    j.firstResponse.breached ? "yes" : "no",
                    j.resolution.breached ? "yes" : "no",
                    j.solvedAt,
                    j.url,
                ];
            }),
        ),
    };
}

export function visibleTicket(ctx: Ctx, id: unknown): ListedRow {
    const t = listed(ctx, Number(id));
    if (t === null) throw notFound("no such ticket");
    return t;
}

export function getTicket(ctx: Ctx, _v: Viewer, p: P) {
    const t = visibleTicket(ctx, p.ticket);
    const nameOf = names(ctx);
    const messages = ctx.db
        .all<{
            ts: string;
            author_id: string;
            internal: number;
            text: string;
            created_at: number;
            edited_at: number | null;
            deleted_at: number | null;
        }>(
            "SELECT ts, author_id, internal, text, created_at, edited_at, deleted_at FROM messages WHERE ticket_id = $t ORDER BY created_at, id",
            { t: t.id },
        )
        .map((m) => ({
            ts: m.ts,
            author: { id: m.author_id, name: nameOf(m.author_id) ?? m.author_id },
            internal: m.internal === 1,
            text: m.text,
            plain: plainText(m.text, nameOf),
            createdAt: iso(m.created_at) as string,
            editedAt: iso(m.edited_at),
            deleted: m.deleted_at !== null,
        }));
    const issues = ctx.db
        .all<{ provider: string; key: string; url: string; created_at: number }>(
            "SELECT provider, key, url, created_at FROM issues WHERE ticket_id = $t ORDER BY id",
            { t: t.id },
        )
        .map((i) => ({
            provider: i.provider,
            key: i.key,
            url: i.url,
            createdAt: iso(i.created_at) as string,
        }));
    const activity = ctx.db
        .all<{ at: number; actor_name: string; action: string; detail: string }>(
            "SELECT at, actor_name, action, detail FROM audit WHERE ticket_id = $t ORDER BY id",
            { t: t.id },
        )
        .map((a) => ({
            at: iso(a.at) as string,
            actor: a.actor_name,
            action: a.action,
            detail: JSON.parse(a.detail) as Record<string, unknown>,
        }));
    // Names for every member mentioned in the thread, so clients can show <@U…> as a name.
    const mentions: Record<string, string> = {};
    for (const m of messages) {
        for (const [, id] of m.text.matchAll(/<@([UW][A-Z0-9]{2,20})(?:\|[^>]*)?>/g)) {
            const name = nameOf(id as string);
            if (name !== null) mentions[id as string] = name;
        }
    }
    return { ticket: ticketJson(ctx, t), messages, issues, activity, mentions };
}

export function updateTicket(ctx: Ctx, v: Viewer, p: P) {
    if (p.status === undefined && p.assignee === undefined)
        throw badRequest("give a status, an assignee, or both");
    const row = visibleTicket(ctx, p.ticket);
    const t = ticketById(ctx, row.id) as TicketRow;
    const actor = actorOf(v);
    if (p.assignee !== undefined) {
        const a = String(p.assignee);
        let userId: number | null;
        if (a === "none") userId = null;
        else if (a === "me") userId = requireUser(v).id;
        else if (/^\d{1,15}$/.test(a)) userId = activeUser(ctx, a).id;
        else throw badRequest("assignee must be me, none or a person's ID");
        assign(ctx, t, userId, actor);
    }
    if (p.status !== undefined) setStatus(ctx, t, p.status as Status, actor);
    return { ticket: ticketJson(ctx, visibleTicket(ctx, t.id)) };
}

/** Throws unless the ticket exists; for operations that act on one. */
export function requireTicket(ctx: Ctx, id: unknown): TicketRow {
    const t = ticketById(ctx, Number(id));
    if (t === null) throw new ApiError(404, "no such ticket");
    return t;
}
