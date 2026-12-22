import { alertText, cardMessage, digestText, MAX_ATTEMPTS } from "../core/alerts.ts";
import type { Ctx } from "../core/context.ts";
import { redact } from "../text.ts";
import { SlackError } from "./api.ts";

interface OutboxRow {
    id: number;
    kind: "card" | "alert" | "digest" | "ephemeral";
    channel: string | null;
    user_id: string | null;
    clock: "first" | "resolution" | null;
    text: string;
    ticket_id: number | null;
    attempts: number;
    created_at: number;
}

// Owlbox's own messages never unfurl links or ping groups (link_names is off,
// https://docs.slack.dev/reference/methods/chat.postMessage).
const QUIET = { link_names: false, unfurl_links: false, unfurl_media: false };
const CHECK_MS = 10 * 60_000;
/** Slack's limit for the text of one section block. */
const SECTION_MAX = 3000;

/**
 * Whether a channel is still internal. Cards, alerts and the digest name every customer, so
 * owlbox refuses to post them in a channel shared with another organisation, even if it was
 * internal when an admin chose it (conversations.info, is_ext_shared).
 */
async function internalChannel(ctx: Ctx, channel: string): Promise<boolean> {
    const known = ctx.channelChecks.get(channel);
    if (known && ctx.now() - known.at < CHECK_MS) return known.internal;
    const r = await (ctx.slack as NonNullable<Ctx["slack"]>).call("conversations.info", {
        channel,
    });
    const c = (r.channel ?? {}) as Record<string, unknown>;
    const internal = c.is_ext_shared !== true && c.is_pending_ext_shared !== true;
    ctx.channelChecks.set(channel, { internal, at: ctx.now() });
    return internal;
}

/**
 * Text as verbatim sections (so Slack doesn't turn "@here" in it into a ping), split at line
 * breaks to fit Slack's limit. The first section's block_id marks which outbox row posted it.
 */
function sections(text: string, marker: string): Record<string, unknown>[] {
    const chunks: string[] = [];
    let current = "";
    for (const line of text.split("\n")) {
        const next = current === "" ? line : `${current}\n${line}`;
        if (next.length > SECTION_MAX && current !== "") {
            chunks.push(current);
            current = line.slice(0, SECTION_MAX);
        } else current = next.slice(0, SECTION_MAX);
    }
    chunks.push(current);
    return chunks.map((chunk, i) => ({
        type: "section",
        ...(i === 0 ? { block_id: marker } : {}),
        text: { type: "mrkdwn", text: chunk, verbatim: true },
    }));
}

const markerOf = (row: OutboxRow) =>
    row.kind === "card" ? `owlbox-card-${row.ticket_id}` : `owlbox-${row.id}`;

/**
 * Whether an earlier attempt was posted after all (Slack posted it, but its answer was lost):
 * owlbox looks for the row's marker among the channel's recent messages before trying again.
 * Returns that message's timestamp, or null.
 */
async function postedBefore(ctx: Ctx, row: OutboxRow): Promise<string | null> {
    const r = await (ctx.slack as NonNullable<Ctx["slack"]>).call("conversations.history", {
        channel: row.channel,
        oldest: String(Math.floor(row.created_at / 1000) - 60),
        limit: 100,
    });
    const marker = markerOf(row);
    for (const m of (r.messages ?? []) as Record<string, unknown>[]) {
        const blocks = (m.blocks ?? []) as { block_id?: unknown }[];
        if (blocks.some((b) => b.block_id === marker) && typeof m.ts === "string") return m.ts;
    }
    return null;
}

function recordCard(ctx: Ctx, ticketId: number | null, channel: string, ts: string): void {
    ctx.db.run("UPDATE tickets SET card_channel = $c, card_ts = $ts WHERE id = $id", {
        id: ticketId,
        c: channel,
        ts,
    });
}

/** Whether this row would post a new message (rather than update a card or send a note). */
function newMessage(ctx: Ctx, row: OutboxRow): boolean {
    if (row.kind === "ephemeral") return false;
    if (row.kind !== "card") return true;
    return (
        ctx.db.get("SELECT 1 FROM tickets WHERE id = $id AND card_ts IS NOT NULL", {
            id: row.ticket_id,
        }) === undefined
    );
}

/** Posts one row; false when there was nothing left to post (its ticket is gone). */
async function send(ctx: Ctx, row: OutboxRow): Promise<boolean> {
    const slack = ctx.slack as NonNullable<Ctx["slack"]>;
    if (row.kind === "ephemeral") {
        await slack.call("chat.postEphemeral", {
            channel: row.channel,
            user: row.user_id,
            text: row.text,
        });
        return true;
    }
    if (row.kind === "card") {
        const msg = row.ticket_id === null ? null : cardMessage(ctx, row.ticket_id);
        if (msg === null) return false;
        const t = ctx.db.get<{ card_channel: string | null; card_ts: string | null }>(
            "SELECT card_channel, card_ts FROM tickets WHERE id = $id",
            { id: row.ticket_id },
        );
        if (t?.card_channel && t.card_ts) {
            await slack.call("chat.update", { channel: t.card_channel, ts: t.card_ts, ...msg });
            return true;
        }
        const [first, ...rest] = msg.blocks as Record<string, unknown>[];
        const blocks = [{ ...first, block_id: markerOf(row) }, ...rest];
        const r = await slack.call("chat.postMessage", {
            channel: row.channel,
            ...msg,
            blocks,
            ...QUIET,
        });
        recordCard(ctx, row.ticket_id, String(r.channel ?? row.channel), String(r.ts ?? ""));
        return true;
    }
    // Alerts and the digest are written now, from the tickets as they are now.
    const text =
        row.kind === "digest"
            ? digestText(ctx)
            : row.ticket_id === null || row.clock === null
              ? null
              : alertText(ctx, row.ticket_id, row.clock);
    if (text === null) return false;
    await slack.call("chat.postMessage", {
        channel: row.channel,
        text,
        blocks: sections(text, markerOf(row)),
        ...QUIET,
    });
    return true;
}

/**
 * Posts what is waiting in the outbox, at least once: failures wait longer each time, up to 8
 * attempts, and before each retry owlbox checks whether the last attempt was posted after all,
 * so a duplicate needs Slack to lose an answer and then hide the message from that check.
 */
export async function deliver(ctx: Ctx): Promise<number> {
    if (ctx.slack === null) return 0;
    const rows = ctx.db.all<OutboxRow>(
        `SELECT id, kind, channel, user_id, clock, text, ticket_id, attempts, created_at FROM outbox
         WHERE sent_at IS NULL AND attempts < $max AND send_after <= $now ORDER BY id LIMIT 25`,
        { now: ctx.now(), max: MAX_ATTEMPTS },
    );
    const done = (id: number) =>
        ctx.db.run("UPDATE outbox SET sent_at = $now, text = '' WHERE id = $id", {
            id,
            now: ctx.now(),
        });
    let sent = 0;
    for (const row of rows) {
        try {
            if (row.channel === null || !(await internalChannel(ctx, row.channel))) {
                ctx.db.run(
                    "UPDATE outbox SET attempts = $max, text = '', last_error = 'refused: the channel is shared with another organisation' WHERE id = $id",
                    { id: row.id, max: MAX_ATTEMPTS },
                );
                ctx.log(
                    `refused to post in ${row.channel}: it is shared with another organisation`,
                );
                continue;
            }
            if (row.attempts > 0 && newMessage(ctx, row)) {
                const ts = await postedBefore(ctx, row);
                if (ts !== null) {
                    if (row.kind === "card") recordCard(ctx, row.ticket_id, row.channel, ts);
                    done(row.id);
                    continue;
                }
            }
            if (await send(ctx, row)) sent++;
            done(row.id);
        } catch (err) {
            const code = err instanceof SlackError ? err.code : redact((err as Error).message);
            const attempts = row.attempts + 1;
            const retryAfter = err instanceof SlackError ? err.retryAfter : null;
            const wait = retryAfter
                ? retryAfter * 1000
                : Math.min(30_000 * 2 ** attempts, 3_600_000);
            const gaveUp = attempts >= MAX_ATTEMPTS;
            ctx.db.run(
                `UPDATE outbox SET attempts = $a, last_error = $e, send_after = $after,
                   text = CASE WHEN $gaveUp = 1 THEN '' ELSE text END
                 WHERE id = $id`,
                {
                    id: row.id,
                    a: attempts,
                    e: code.slice(0, 200),
                    after: ctx.now() + wait,
                    gaveUp: gaveUp ? 1 : 0,
                },
            );
            ctx.log(`posting to Slack failed (${code}); ${gaveUp ? "gave up" : "will try again"}`);
            if (retryAfter) break;
        }
    }
    return sent;
}
