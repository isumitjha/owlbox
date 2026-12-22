import { queueNote } from "../core/alerts.ts";
import {
    type Actor,
    type Ctx,
    internalTeams,
    SLACK_CHANNEL,
    SLACK_USER,
    userBySlackId,
} from "../core/context.ts";
import { lookupPerson } from "../core/people.ts";
import {
    type AccountRow,
    accountById,
    addReply,
    assign,
    deleteMessage,
    editMessage,
    type Incoming,
    openTicket,
    type Status,
    setStatus,
    ticketById,
    ticketByThread,
} from "../core/tickets.ts";

// What owlbox does with each Socket Mode envelope
// (https://docs.slack.dev/apis/events-api/using-socket-mode). The socket is opened by owlbox
// with your app-level token, so Slack needs no signature on it; owlbox still trusts no field
// it doesn't need, and checks every channel, thread and person against its own records.

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === "object" && v !== null ? (v as Obj) : {});
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
/** A Slack message timestamp such as "1765000000.000100"; anything else is dropped. */
const stamp = (v: unknown): string | null => {
    const s = str(v);
    return s !== null && /^\d{9,12}\.\d{6}$/.test(s) ? s : null;
};

/** Reactions on a ticket's first message that change its status. Skin tones are ignored. */
export const REACTIONS: Record<string, Status> = {
    white_check_mark: "solved",
    heavy_check_mark: "solved",
    ballot_box_with_check: "solved",
    hourglass_flowing_sand: "pending",
    hourglass: "pending",
    eyes: "open",
};

/**
 * Whether a member belongs to your own organisation. Slack has no single field for this
 * (https://docs.slack.dev/apis/slack-connect): the member's team must be yours (or in
 * OWLBOX_INTERNAL_TEAMS, or your Enterprise organisation), and guests of your own workspace
 * count as customers.
 */
export async function isInternal(ctx: Ctx, user: string, team: string | null): Promise<boolean> {
    const person = await lookupPerson(ctx, user);
    // Without Slack's answer a guest and a colleague look alike; treat them as a customer.
    if (person === null || person.guest === 1) return false;
    const teamId = team ?? person?.team_id ?? null;
    if (teamId !== null && internalTeams(ctx).has(teamId)) return true;
    const enterprise = ctx.db.meta("enterprise_id");
    return enterprise !== null && person?.enterprise_id === enterprise;
}

/** Records an event ID; false if it was handled before (Slack delivers again after a retry). */
function claim(ctx: Ctx, eventId: string): boolean {
    return (
        ctx.db.run("INSERT OR IGNORE INTO events (id, received_at) VALUES ($id, $now)", {
            id: eventId,
            now: ctx.now(),
        }).changes === 1
    );
}

function customerChannel(ctx: Ctx, channel: string | null): AccountRow | null {
    if (channel === null || !SLACK_CHANNEL.test(channel)) return null;
    const row = ctx.db.get<{ account_id: number }>(
        "SELECT account_id FROM channels WHERE id = $id",
        { id: channel },
    );
    return row ? accountById(ctx, row.account_id) : null;
}

const slackActor = (ctx: Ctx, user: string): Actor => {
    const u = userBySlackId(ctx, user);
    if (u && u.active === 1) return { id: `user:${u.id}`, name: u.name };
    return {
        id: `slack:${user}`,
        name:
            ctx.db.get<{ name: string }>("SELECT name FROM people WHERE slack_user_id = $id", {
                id: user,
            })?.name ?? user,
    };
};

export type Outcome =
    | "ticket"
    | "reply"
    | "edited"
    | "deleted"
    | "status"
    | "assigned"
    | "duplicate"
    | "ignored";

async function onMessage(ctx: Ctx, eventId: string, e: Obj): Promise<Outcome> {
    const channel = str(e.channel);
    const account = customerChannel(ctx, channel);
    if (account === null || channel === null) return "ignored";
    const subtype = str(e.subtype);
    if (subtype === "message_changed") {
        const m = obj(e.message);
        const ts = stamp(m.ts);
        if (ts === null || typeof m.text !== "string") return "ignored";
        // A deleted message that has replies stays as a tombstone instead of disappearing.
        if (m.subtype === "tombstone")
            return ctx.db.tx(() =>
                !claim(ctx, eventId)
                    ? "duplicate"
                    : deleteMessage(ctx, channel, ts)
                      ? "deleted"
                      : "ignored",
            );
        return ctx.db.tx(() =>
            !claim(ctx, eventId)
                ? "duplicate"
                : editMessage(ctx, channel, ts, m.text as string)
                  ? "edited"
                  : "ignored",
        );
    }
    if (subtype === "message_deleted") {
        const ts = stamp(e.deleted_ts);
        if (ts === null) return "ignored";
        return ctx.db.tx(() =>
            !claim(ctx, eventId)
                ? "duplicate"
                : deleteMessage(ctx, channel, ts)
                  ? "deleted"
                  : "ignored",
        );
    }
    // People's messages only: never bots or apps (owlbox included), joins or other notices.
    if (subtype !== null && subtype !== "thread_broadcast" && subtype !== "file_share")
        return "ignored";
    const user = str(e.user);
    const ts = stamp(e.ts);
    if (e.bot_id !== undefined || user === null || !SLACK_USER.test(user) || ts === null)
        return "ignored";
    const thread = stamp(e.thread_ts);
    const topLevel = thread === null || thread === ts;
    if (!topLevel && ticketByThread(ctx, channel, thread) === null) return "ignored";
    const internal = await isInternal(ctx, user, str(e.user_team));
    if (topLevel && internal) return "ignored";
    const m: Incoming = {
        channel,
        ts,
        user,
        internal,
        text: typeof e.text === "string" ? e.text : "",
    };
    return ctx.db.tx(() => {
        if (!claim(ctx, eventId)) return "duplicate";
        if (topLevel) return openTicket(ctx, account, m) ? "ticket" : "ignored";
        const t = ticketByThread(ctx, channel, thread as string);
        return t && addReply(ctx, t, m) ? "reply" : "ignored";
    });
}

async function onReaction(ctx: Ctx, eventId: string, e: Obj): Promise<Outcome> {
    const item = obj(e.item);
    const channel = str(item.channel);
    const ts = stamp(item.ts);
    const user = str(e.user);
    const reaction = str(e.reaction)?.split("::")[0];
    const status = reaction === undefined ? undefined : REACTIONS[reaction];
    if (item.type !== "message" || channel === null || ts === null || user === null || !status)
        return "ignored";
    if (customerChannel(ctx, channel) === null || ticketByThread(ctx, channel, ts) === null)
        return "ignored";
    if (!SLACK_USER.test(user) || !(await isInternal(ctx, user, null))) return "ignored";
    return ctx.db.tx(() => {
        if (!claim(ctx, eventId)) return "duplicate";
        const t = ticketByThread(ctx, channel, ts);
        if (t === null) return "ignored";
        const actor = slackActor(ctx, user);
        let changed = setStatus(ctx, t, status, actor);
        // 👀 also means "mine", for people who use the inbox.
        const agent = userBySlackId(ctx, user);
        if (reaction === "eyes" && t.assignee_id === null && agent?.active === 1)
            changed = assign(ctx, t, agent.id, actor) || changed;
        return changed ? "status" : "ignored";
    });
}

const ACTIONS: Record<string, Status | "take"> = {
    "ticket.take": "take",
    "ticket.pending": "pending",
    "ticket.solved": "solved",
    "ticket.open": "open",
};

/**
 * A button on a ticket card. The person who pressed it is `user.id` / `user.team_id` (the
 * payload's `team` is the installation, https://docs.slack.dev/reference/interaction-payloads/block_actions-payload).
 */
async function onAction(ctx: Ctx, p: Obj): Promise<Outcome> {
    if (p.type !== "block_actions") return "ignored";
    const action = obj((p.actions as unknown[] | undefined)?.[0]);
    const what = ACTIONS[str(action.action_id) ?? ""];
    const ticketId = Number(str(action.value));
    const who = obj(p.user);
    const user = str(who.id);
    const channel = str(obj(p.channel).id) ?? str(obj(p.container).channel_id);
    if (!what || !Number.isSafeInteger(ticketId) || user === null || !SLACK_USER.test(user))
        return "ignored";
    if (!(await isInternal(ctx, user, str(who.team_id)))) {
        ctx.log(`ignored a ticket button pressed by ${user}, who is not in your organisation`);
        return "ignored";
    }
    return ctx.db.tx(() => {
        const t = ticketById(ctx, ticketId);
        if (t === null) return "ignored";
        const actor = slackActor(ctx, user);
        if (what !== "take") return setStatus(ctx, t, what, actor) ? "status" : "ignored";
        const agent = userBySlackId(ctx, user);
        if (agent === null || agent.active !== 1) {
            if (channel)
                queueNote(
                    ctx,
                    channel,
                    user,
                    "Only people who use the owlbox inbox can take tickets. Ask an owlbox admin to add you.",
                );
            return "ignored";
        }
        return assign(ctx, t, agent.id, actor) ? "assigned" : "ignored";
    });
}

/** Handles one Socket Mode envelope (already acknowledged). */
export async function handleEnvelope(ctx: Ctx, envelope: unknown): Promise<Outcome> {
    const env = obj(envelope);
    const payload = obj(env.payload);
    if (env.type === "interactive") return onAction(ctx, payload);
    if (env.type !== "events_api" || payload.type !== "event_callback") return "ignored";
    const eventId = str(payload.event_id);
    if (eventId === null || eventId.length > 100) return "ignored";
    if (ctx.db.get("SELECT 1 FROM events WHERE id = $id", { id: eventId })) return "duplicate";
    const e = obj(payload.event);
    if (e.type === "message") return onMessage(ctx, eventId, e);
    if (e.type === "reaction_added") return onReaction(ctx, eventId, e);
    return "ignored";
}
