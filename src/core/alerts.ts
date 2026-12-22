import { escapeSlack } from "../slack/mrkdwn.ts";
import { clip } from "../text.ts";
import { audit, type Ctx, SYSTEM, setting, timeZone } from "./context.ts";
import { nameOf } from "./people.ts";
import { MINUTE, wall, zonedTime } from "./sla.ts";
import type { TicketRow } from "./tickets.ts";

// Everything owlbox posts to Slack goes through the outbox, and only to your internal channel
// (or as a private note to one of your people). Nothing is ever posted in a customer channel.
// Text that customers or admins wrote is escaped with escapeSlack, so it can't mention anyone,
// link anywhere or name a channel.

const STATUS_LABEL: Record<string, string> = { open: "Open", pending: "Pending", solved: "Solved" };

/** Queues an update of the ticket's card in the internal channel (one per ticket at a time). */
export function queueCard(ctx: Ctx, ticketId: number): void {
    const channel = setting(ctx, "alertChannel");
    const t = ctx.db.get<{ card_channel: string | null }>(
        "SELECT card_channel FROM tickets WHERE id = $id",
        { id: ticketId },
    );
    const target = t?.card_channel ?? channel;
    if (!target) return;
    const waiting = ctx.db.get(
        "SELECT 1 FROM outbox WHERE kind = 'card' AND ticket_id = $t AND sent_at IS NULL AND attempts < $max",
        { t: ticketId, max: MAX_ATTEMPTS },
    );
    if (waiting) return;
    ctx.db.run(
        "INSERT INTO outbox (kind, channel, ticket_id, created_at, send_after) VALUES ('card', $c, $t, $now, $now)",
        { c: target, t: ticketId, now: ctx.now() },
    );
}

/** Queues the alert that a ticket missed one of its targets. */
function queueAlert(ctx: Ctx, channel: string, ticketId: number, clock: "first" | "resolution") {
    ctx.db.run(
        "INSERT INTO outbox (kind, channel, ticket_id, clock, created_at, send_after) VALUES ('alert', $c, $t, $clock, $now, $now)",
        { c: channel, t: ticketId, clock, now: ctx.now() },
    );
}

export function queueDigest(ctx: Ctx, channel: string) {
    ctx.db.run(
        "INSERT INTO outbox (kind, channel, created_at, send_after) VALUES ('digest', $c, $now, $now)",
        { c: channel, now: ctx.now() },
    );
}

/** A note only `user` sees, in `channel`. */
export function queueNote(ctx: Ctx, channel: string, user: string, text: string) {
    ctx.db.run(
        "INSERT INTO outbox (kind, channel, user_id, text, created_at, send_after) VALUES ('ephemeral', $c, $u, $text, $now, $now)",
        { c: channel, u: user, text, now: ctx.now() },
    );
}

export const MAX_ATTEMPTS = 8;

interface CardRow extends TicketRow {
    account_name: string;
    assignee_name: string | null;
}

const WITH_NAMES = `SELECT t.*, a.name AS account_name, u.name AS assignee_name
    FROM tickets t JOIN accounts a ON a.id = t.account_id
    LEFT JOIN users u ON u.id = t.assignee_id`;

const link = (ctx: Ctx, id: number, label: string) =>
    `<${ctx.baseUrl}/tickets/${id}|${escapeSlack(label)}>`;

function when(ctx: Ctx, ms: number): string {
    return new Intl.DateTimeFormat("en-GB", {
        timeZone: timeZone(ctx),
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
    }).format(ms);
}

/** The card for a ticket: who asked, its status and clocks, and buttons for your team. */
export function cardMessage(
    ctx: Ctx,
    ticketId: number,
): { text: string; blocks: unknown[] } | null {
    const t = ctx.db.get<CardRow>(`${WITH_NAMES} WHERE t.id = $id`, { id: ticketId });
    if (t === undefined) return null;
    const clocks: string[] = [];
    if (t.first_response_at === null && t.first_response_due !== null && t.status !== "solved")
        clocks.push(`first response due ${when(ctx, t.first_response_due)}`);
    if (t.first_breached_at !== null) clocks.push("first response late");
    if (t.resolution_breached_at !== null) clocks.push("resolution late");
    const head = `*${link(ctx, t.id, `#${t.id}`)} · ${escapeSlack(t.account_name)}* · <#${t.channel_id}>`;
    const body = [
        head,
        `>${escapeSlack(clip(t.title, 200))}`,
        `From ${escapeSlack(nameOf(ctx, t.requester_id))} · *${STATUS_LABEL[t.status]}* · ${
            t.assignee_name ? `assigned to ${escapeSlack(t.assignee_name)}` : "unassigned"
        }${clocks.length ? ` · ${clocks.join(" · ")}` : ""}`,
    ].join("\n");
    const button = (action: string, label: string) => ({
        type: "button",
        action_id: `ticket.${action}`,
        text: { type: "plain_text", text: label },
        value: String(t.id),
    });
    const buttons = [button("take", "Take it")];
    if (t.status !== "pending") buttons.push(button("pending", "Pending"));
    if (t.status !== "solved") buttons.push(button("solved", "Solved"));
    if (t.status !== "open") buttons.push(button("open", "Reopen"));
    return {
        text: `Ticket #${t.id} from ${escapeSlack(t.account_name)}: ${escapeSlack(clip(t.title, 200))}`,
        blocks: [
            // verbatim: Slack must not turn "@here" or a group handle in customer text into a ping.
            { type: "section", text: { type: "mrkdwn", text: body, verbatim: true } },
            { type: "actions", block_id: `ticket-${t.id}`, elements: buttons },
        ],
    };
}

/** An alert's text, from the ticket as it is now; null if the ticket is gone. */
export function alertText(ctx: Ctx, ticketId: number, kind: "first" | "resolution"): string | null {
    const t = ctx.db.get<CardRow>(`${WITH_NAMES} WHERE t.id = $id`, { id: ticketId });
    if (t === undefined) return null;
    const what = kind === "first" ? "First response is late" : "Resolution is late";
    return [
        `:rotating_light: *${what}* on ${link(ctx, t.id, `ticket #${t.id}`)} from *${escapeSlack(t.account_name)}*`,
        `>${escapeSlack(clip(t.title, 200))}`,
        t.assignee_name ? `Assigned to ${escapeSlack(t.assignee_name)}` : "Nobody is assigned",
    ].join("\n");
}

/**
 * Marks every ticket whose clock ran out and queues one alert for each, in one transaction:
 * the breach is recorded once, so the alert is queued once (and posted at least once).
 */
export function sweep(ctx: Ctx): { first: number; resolution: number } {
    const now = ctx.now();
    const channel = setting(ctx, "alertChannel");
    return ctx.db.tx(() => {
        const first = ctx.db.all<{ id: number }>(
            `SELECT t.id FROM tickets t WHERE t.first_response_at IS NULL AND t.status <> 'solved'
             AND t.first_response_due <= $now AND t.first_breached_at IS NULL`,
            { now },
        );
        for (const t of first) {
            ctx.db.run("UPDATE tickets SET first_breached_at = $now WHERE id = $id", {
                id: t.id,
                now,
            });
            audit(ctx, SYSTEM, "ticket.breached", t.id, { clock: "first_response" });
            if (channel) queueAlert(ctx, channel, t.id, "first");
            queueCard(ctx, t.id);
        }
        const resolution = ctx.db.all<{ id: number }>(
            `SELECT t.id FROM tickets t WHERE t.status = 'open' AND t.resolution_due <= $now AND t.resolution_breached_at IS NULL`,
            { now },
        );
        for (const t of resolution) {
            ctx.db.run("UPDATE tickets SET resolution_breached_at = $now WHERE id = $id", {
                id: t.id,
                now,
            });
            audit(ctx, SYSTEM, "ticket.breached", t.id, { clock: "resolution" });
            if (channel) queueAlert(ctx, channel, t.id, "resolution");
            queueCard(ctx, t.id);
        }
        return { first: first.length, resolution: resolution.length };
    });
}

/** The start of the local day before the one `ms` falls on, and of that day itself. */
function yesterday(ms: number, tz: string): [number, number] {
    const w = wall(ms, tz);
    const today = zonedTime(w.y, w.mo, w.d, 0, tz);
    const y = new Date(Date.UTC(w.y, w.mo - 1, w.d - 1));
    return [zonedTime(y.getUTCFullYear(), y.getUTCMonth() + 1, y.getUTCDate(), 0, tz), today];
}

/** The daily digest: what is open, what is late, and what happened yesterday. */
export function digestText(ctx: Ctx): string {
    const now = ctx.now();
    const [from, to] = yesterday(now, timeZone(ctx));
    const count = (sql: string, params: Record<string, number> = {}) =>
        (
            ctx.db.get<{ n: number }>(
                `SELECT COUNT(*) AS n FROM tickets t WHERE ${sql}`,
                params,
            ) as {
                n: number;
            }
        ).n;
    const late = `(t.first_breached_at IS NOT NULL OR t.resolution_breached_at IS NOT NULL)`;
    const lines = [
        `*owlbox daily digest* · ${new Intl.DateTimeFormat("en-GB", { timeZone: timeZone(ctx), dateStyle: "medium" }).format(now)}`,
        `Open: *${count("t.status = 'open'")}* · Pending: *${count("t.status = 'pending'")}* · Late and not solved: *${count(`t.status <> 'solved' AND ${late}`)}*`,
        `Yesterday: ${count("t.created_at >= $from AND t.created_at < $to", { from, to })} new, ${count("t.solved_at >= $from AND t.solved_at < $to", { from, to })} solved`,
    ];
    const accounts = ctx.db.all<{ name: string; open: number; pending: number; late: number }>(
        `SELECT a.name, SUM(t.status = 'open') AS open, SUM(t.status = 'pending') AS pending,
                SUM(t.status <> 'solved' AND ${late}) AS late
         FROM tickets t JOIN accounts a ON a.id = t.account_id
         WHERE t.status <> 'solved' GROUP BY a.id ORDER BY open DESC, a.name LIMIT 15`,
    );
    if (accounts.length > 0) {
        lines.push("", "*By account*");
        for (const a of accounts)
            lines.push(
                `• ${escapeSlack(a.name)}: ${a.open} open, ${a.pending} pending${a.late ? `, ${a.late} late` : ""}`,
            );
    }
    const oldest = ctx.db.all<{ id: number; title: string; created_at: number; account: string }>(
        `SELECT t.id, t.title, t.created_at, a.name AS account FROM tickets t
         JOIN accounts a ON a.id = t.account_id
         WHERE t.status = 'open' AND t.assignee_id IS NULL ORDER BY t.created_at LIMIT 5`,
    );
    if (oldest.length > 0) {
        lines.push("", "*Oldest unassigned*");
        for (const t of oldest) {
            const hours = Math.floor((now - t.created_at) / (60 * MINUTE));
            const age = hours >= 48 ? `${Math.floor(hours / 24)}d` : `${hours}h`;
            lines.push(
                `• ${link(ctx, t.id, `#${t.id}`)} ${escapeSlack(t.account)} · ${age} · ${escapeSlack(clip(t.title, 80))}`,
            );
        }
    }
    return lines.join("\n");
}

/** Queues today's digest once its time has come (digest time in the configured time zone). */
export function digestIfDue(ctx: Ctx): boolean {
    const time = setting(ctx, "digestTime");
    const channel = setting(ctx, "alertChannel");
    if (!time || !channel) return false;
    const w = wall(ctx.now(), timeZone(ctx));
    const [h, m] = time.split(":").map(Number) as [number, number];
    const today = `${w.y}-${w.mo}-${w.d}`;
    if (w.minutes < h * 60 + m || ctx.db.meta("digest_last") === today) return false;
    ctx.db.tx(() => {
        ctx.db.setMeta("digest_last", today);
        queueDigest(ctx, channel);
    });
    return true;
}
