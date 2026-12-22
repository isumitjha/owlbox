import type { Auth } from "../auth.ts";
import type { Secrets } from "../config.ts";
import type { Db } from "../db.ts";
import { ApiError, badRequest, notFound } from "../errors.ts";
import type { Limiter } from "../limits.ts";
import type { SlackClient } from "../slack/api.ts";
import { cleanLine } from "../text.ts";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface Ctx {
    db: Db;
    auth: Auth;
    limiter: Limiter;
    /** The server's public origin, for links in Slack messages. */
    baseUrl: string;
    now: () => number;
    /** Slack's Web API with the bot token; null when Slack is not configured. */
    slack: SlackClient | null;
    secrets: Secrets;
    /** For GitHub and Linear (tests pass a fake). */
    fetch: FetchLike;
    /** Team IDs from OWLBOX_INTERNAL_TEAMS; the bot's own team is added from the database. */
    extraTeams: string[];
    /** What the Socket Mode connection is doing, for the settings page. */
    socket: { state: string };
    /** Channels owlbox checked before posting: whether each is internal, and when it looked. */
    channelChecks: Map<string, { internal: boolean; at: number }>;
    log: (message: string) => void;
}

export interface UserRow {
    id: number;
    slack_user_id: string;
    name: string;
    role: "admin" | "agent";
    active: number;
    created_at: number;
}

/** Who is asking. The local CLI is the operator and may do anything. */
export interface Viewer {
    user: UserRow | null;
    operator: boolean;
    ip: string;
}

/** Who did something, for the audit log. */
export interface Actor {
    id: string;
    name: string;
}

export type P = Record<string, unknown>;

export const isAdmin = (v: Viewer) => v.operator || v.user?.role === "admin";

export function actorOf(v: Viewer): Actor {
    if (v.user) return { id: `user:${v.user.id}`, name: v.user.name };
    return { id: "cli", name: "owlbox CLI" };
}

export const SYSTEM: Actor = { id: "owlbox", name: "owlbox" };

export const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** Every team ID that counts as your own organisation. */
export function internalTeams(ctx: Ctx): Set<string> {
    const home = ctx.db.meta("team_id");
    return new Set(home ? [home, ...ctx.extraTeams] : ctx.extraTeams);
}

export function audit(
    ctx: Ctx,
    actor: Actor,
    action: string,
    ticketId: number | null,
    detail: Record<string, unknown> = {},
): void {
    ctx.db.run(
        "INSERT INTO audit (at, actor, actor_name, action, ticket_id, detail) VALUES ($at, $a, $n, $act, $t, $d)",
        {
            at: ctx.now(),
            a: actor.id,
            n: actor.name,
            act: action,
            t: ticketId,
            d: JSON.stringify(detail),
        },
    );
}

/** A one-line field: trimmed, whitespace collapsed, within its length limits. */
export function line(value: unknown, field: string, min: number, max: number): string {
    const s = cleanLine(String(value ?? ""));
    if (s.length < min) throw badRequest(`${field} is required`);
    if (s.length > max) throw badRequest(`${field} must be at most ${max} characters`);
    return s;
}

export const SLACK_USER = /^[UW][A-Z0-9]{2,20}$/;
export const SLACK_CHANNEL = /^[CG][A-Z0-9]{2,20}$/;

export function slackUserId(value: unknown): string {
    const s = String(value ?? "").trim();
    if (!SLACK_USER.test(s)) throw badRequest("a Slack member ID looks like U0123ABCD");
    return s;
}

export function slackChannelId(value: unknown): string {
    const s = String(value ?? "").trim();
    if (!SLACK_CHANNEL.test(s)) throw badRequest("a Slack channel ID looks like C0123ABCD");
    return s;
}

export function userById(ctx: Ctx, id: number): UserRow | null {
    return ctx.db.get<UserRow>("SELECT * FROM users WHERE id = $id", { id }) ?? null;
}

export function userBySlackId(ctx: Ctx, slackId: string): UserRow | null {
    return (
        ctx.db.get<UserRow>("SELECT * FROM users WHERE slack_user_id = $s", { s: slackId }) ?? null
    );
}

export function activeUser(ctx: Ctx, id: unknown): UserRow {
    const u = userById(ctx, Number(id));
    if (u === null || u.active !== 1) throw notFound("no such person");
    return u;
}

export function requireUser(v: Viewer): UserRow {
    if (v.user === null) throw new ApiError(401, "sign in first");
    return v.user;
}

/** Settings kept in the database, editable in the inbox. */
export const SETTINGS = {
    alertChannel: "alert_channel",
    digestTime: "digest_time",
    timeZone: "time_zone",
    githubRepo: "github_repo",
    linearTeam: "linear_team",
} as const;

export function setting(ctx: Ctx, name: keyof typeof SETTINGS): string | null {
    return ctx.db.meta(SETTINGS[name]);
}

export function timeZone(ctx: Ctx): string {
    return setting(ctx, "timeZone") ?? "UTC";
}
