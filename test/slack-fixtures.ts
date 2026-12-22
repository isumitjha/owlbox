import type { Answer, SlackClient } from "../src/slack/api.ts";
import { SlackError } from "../src/slack/api.ts";

// Slack's Socket Mode envelopes and Web API answers, in the shapes Slack documents
// (https://docs.slack.dev/apis/events-api/using-socket-mode, https://docs.slack.dev/apis/events-api,
// https://docs.slack.dev/reference/events/message, https://docs.slack.dev/reference/methods/users.info,
// https://docs.slack.dev/reference/interaction-payloads/block_actions-payload). No network.

export const HOME = "THOME0001";
export const CUSTOMER_TEAM = "TACME0001";
export const OTHER_CUSTOMER_TEAM = "TBETA0001";
export const APP_ID = "A0OWLBOX1";
export const BOT_USER = "UBOT00001";

/** Members the fake Slack knows: [team, display name, extra user fields]. */
export const MEMBERS: Record<string, [string, string, Record<string, unknown>?]> = {
    UADMIN001: [HOME, "Ada Admin"],
    UAGENT001: [HOME, "Abe Agent"],
    USTAFF001: [HOME, "Sam Staff"],
    UGUEST001: [HOME, "Gus Guest", { is_restricted: true }],
    UCUST0001: [CUSTOMER_TEAM, "Cara Customer"],
    UCUST0002: [CUSTOMER_TEAM, "Cody Customer"],
    UBETA0001: [OTHER_CUSTOMER_TEAM, "Bea Beta"],
    [BOT_USER]: [HOME, "owlbox", { is_bot: true }],
};

/** A users.info answer for a member, as Slack sends it. */
export function userInfo(id: string): Answer {
    const m = MEMBERS[id];
    if (!m) throw new SlackError("user_not_found");
    const [team, name, extra = {}] = m;
    return {
        ok: true,
        user: {
            id,
            team_id: team,
            name: name.toLowerCase().replace(/\s+/g, "."),
            deleted: false,
            real_name: name,
            tz: "Europe/Berlin",
            profile: { display_name: name, real_name: name, team: team },
            is_admin: false,
            is_owner: false,
            is_bot: false,
            is_restricted: false,
            is_ultra_restricted: false,
            is_stranger: false,
            ...extra,
        },
    };
}

export interface Call {
    method: string;
    args: Record<string, unknown>;
}

/** A fake Web API: answers from MEMBERS and CHANNELS, records every call, fails on request. */
export class FakeSlack implements SlackClient {
    readonly calls: Call[] = [];
    readonly fail = new Map<string, string>();
    /** Methods that take effect but whose answer is lost on the way back, once each. */
    readonly loseAnswer = new Set<string>();
    /** What was posted in each channel, newest last, as conversations.history returns it. */
    readonly history = new Map<string, Record<string, unknown>[]>();
    readonly channels = new Map<string, Record<string, unknown>>([
        [
            "CACME0001",
            { name: "acme-support", is_ext_shared: true, is_shared: true, is_member: true },
        ],
        [
            "CBETA0001",
            { name: "beta-support", is_ext_shared: true, is_shared: true, is_member: true },
        ],
        [
            "CALERT001",
            { name: "support-alerts", is_ext_shared: false, is_shared: false, is_member: true },
        ],
    ]);
    private counter = 0;
    private readonly now: () => number;

    /** `now` is the test's clock, so message timestamps match it. */
    constructor(now: () => number = Date.now) {
        this.now = now;
    }

    private nextTs(): string {
        return `${Math.floor(this.now() / 1000)}.${String(++this.counter).padStart(6, "0")}`;
    }

    async call(method: string, args: Record<string, unknown> = {}): Promise<Answer> {
        this.calls.push({ method, args });
        const failure = this.fail.get(method);
        if (failure) throw new SlackError(failure, failure === "ratelimited" ? 30 : null);
        switch (method) {
            case "users.info":
                return userInfo(String(args.user));
            case "conversations.info": {
                const c = this.channels.get(String(args.channel));
                if (!c) throw new SlackError("channel_not_found");
                return { ok: true, channel: { id: args.channel, is_private: false, ...c } };
            }
            case "chat.postMessage": {
                const ts = this.nextTs();
                const channel = String(args.channel);
                const posted = {
                    type: "message",
                    ts,
                    text: args.text,
                    blocks: args.blocks ?? [],
                    bot_id: "B0OWLBOX1",
                };
                this.history.set(channel, [...(this.history.get(channel) ?? []), posted]);
                if (this.loseAnswer.delete(method))
                    throw new SlackError("request failed (timeout)");
                return { ok: true, channel, ts, message: posted };
            }
            case "conversations.history": {
                const oldest = Number(args.oldest ?? 0);
                const messages = (this.history.get(String(args.channel)) ?? []).filter(
                    (m) => Number(m.ts) > oldest,
                );
                return { ok: true, messages: [...messages].reverse(), has_more: false };
            }
            case "chat.update":
                return { ok: true, channel: args.channel, ts: args.ts };
            case "chat.postEphemeral":
                return { ok: true, message_ts: this.nextTs() };
            case "auth.test":
                return {
                    ok: true,
                    url: "https://home.slack.com/",
                    team: "Home",
                    user: "owlbox",
                    team_id: HOME,
                    user_id: BOT_USER,
                    bot_id: "B0OWLBOX1",
                };
            default:
                throw new SlackError("unknown_method");
        }
    }

    sent(method: string): Record<string, unknown>[] {
        return this.calls.filter((c) => c.method === method).map((c) => c.args);
    }
}

let counter = 0;

function wrap(event: Record<string, unknown>, eventId?: string) {
    counter++;
    return {
        envelope_id: `env-${counter}`,
        type: "events_api",
        accepts_response_payload: false,
        retry_attempt: 0,
        retry_reason: "",
        payload: {
            token: "verification-token-unused",
            team_id: HOME,
            context_team_id: HOME,
            api_app_id: APP_ID,
            event,
            type: "event_callback",
            event_id: eventId ?? `Ev${String(counter).padStart(8, "0")}`,
            event_time: Math.floor(Number(event.ts ?? event.event_ts ?? 0)),
            authorizations: [
                {
                    enterprise_id: null,
                    team_id: HOME,
                    user_id: BOT_USER,
                    is_bot: true,
                    is_enterprise_install: false,
                },
            ],
            is_ext_shared_channel: true,
        },
    };
}

/** A message event: top-level unless `thread` is given. */
export function message(o: {
    channel: string;
    user: string;
    text: string;
    ts: string;
    thread?: string;
    eventId?: string;
    subtype?: string;
    extra?: Record<string, unknown>;
}) {
    const team = MEMBERS[o.user]?.[0];
    return wrap(
        {
            type: "message",
            channel: o.channel,
            user: o.user,
            text: o.text,
            ts: o.ts,
            ...(o.thread ? { thread_ts: o.thread, parent_user_id: "UCUST0001" } : {}),
            ...(o.subtype ? { subtype: o.subtype } : {}),
            // `team` is usually the installing workspace; `user_team` is the author's.
            team: HOME,
            ...(team ? { user_team: team, source_team: team } : {}),
            channel_type: "channel",
            event_ts: o.ts,
            blocks: [],
            ...o.extra,
        },
        o.eventId,
    );
}

export function edited(o: {
    channel: string;
    ts: string;
    text: string;
    user: string;
    eventId?: string;
}) {
    return wrap(
        {
            type: "message",
            subtype: "message_changed",
            hidden: true,
            channel: o.channel,
            ts: `${Number(o.ts) + 5}.000000`,
            event_ts: `${Number(o.ts) + 5}.000000`,
            message: {
                type: "message",
                user: o.user,
                text: o.text,
                ts: o.ts,
                edited: { user: o.user, ts: `${Number(o.ts) + 5}.000000` },
            },
            previous_message: { type: "message", user: o.user, text: "before", ts: o.ts },
            channel_type: "channel",
        },
        o.eventId,
    );
}

export function deleted(o: { channel: string; ts: string; eventId?: string }) {
    return wrap(
        {
            type: "message",
            subtype: "message_deleted",
            hidden: true,
            channel: o.channel,
            ts: `${Number(o.ts) + 9}.000000`,
            deleted_ts: o.ts,
            event_ts: `${Number(o.ts) + 9}.000000`,
            channel_type: "channel",
        },
        o.eventId,
    );
}

export function reaction(o: {
    channel: string;
    ts: string;
    user: string;
    reaction: string;
    eventId?: string;
}) {
    return wrap(
        {
            type: "reaction_added",
            user: o.user,
            reaction: o.reaction,
            item_user: "UCUST0001",
            item: { type: "message", channel: o.channel, ts: o.ts },
            event_ts: `${Number(o.ts) + 30}.000000`,
        },
        o.eventId,
    );
}

/** A button press on a ticket card. */
export function button(o: {
    user: string;
    action: string;
    ticket: number | string;
    team?: string;
}) {
    counter++;
    return {
        envelope_id: `env-${counter}`,
        type: "interactive",
        accepts_response_payload: true,
        payload: {
            type: "block_actions",
            user: {
                id: o.user,
                username: o.user.toLowerCase(),
                team_id: o.team ?? MEMBERS[o.user]?.[0],
            },
            api_app_id: APP_ID,
            token: "verification-token-unused",
            container: {
                type: "message",
                message_ts: "1765000000.000100",
                channel_id: "CALERT001",
                is_ephemeral: false,
            },
            trigger_id: "1.2.3",
            team: { id: HOME, domain: "home" },
            channel: { id: "CALERT001", name: "support-alerts" },
            message: { ts: "1765000000.000100", type: "message" },
            response_url: "https://hooks.slack.com/actions/T/1/2",
            actions: [
                {
                    action_id: o.action,
                    block_id: `ticket-${o.ticket}`,
                    text: { type: "plain_text", text: "x" },
                    value: String(o.ticket),
                    type: "button",
                    action_ts: "1765000001.000000",
                },
            ],
        },
    };
}

/** Slack message timestamps for a clock in milliseconds. */
export const tsAt = (ms: number, n = 100) =>
    `${Math.floor(ms / 1000)}.${String(n).padStart(6, "0")}`;
