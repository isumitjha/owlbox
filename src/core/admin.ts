import { badRequest, conflict, notFound } from "../errors.ts";
import { SlackError } from "../slack/api.ts";
import { digestText, queueDigest } from "./alerts.ts";
import {
    actorOf,
    audit,
    type Ctx,
    internalTeams,
    iso,
    line,
    type P,
    requireUser,
    SETTINGS,
    setting,
    slackChannelId,
    slackUserId,
    timeZone,
    type UserRow,
    userById,
    userBySlackId,
    type Viewer,
} from "./context.ts";
import { learnWorkspace, lookupPerson } from "./people.ts";
import {
    businessTimeBetween,
    DAY,
    formatHours,
    HoursError,
    MINUTE,
    parseHolidays,
    parseHours,
    validTimeZone,
} from "./sla.ts";
import { type AccountRow, accountHours } from "./tickets.ts";

// --- accounts --------------------------------------------------------------------------------

function accountJson(a: AccountRow & { channels?: number; open?: number }) {
    return {
        id: a.id,
        name: a.name,
        firstResponseMinutes: a.first_response_minutes,
        resolutionMinutes: a.resolution_minutes,
        hours: a.hours ?? "24/7",
        holidays: a.holidays ? a.holidays.split(",") : [],
        channels: a.channels ?? 0,
        openTickets: a.open ?? 0,
        createdAt: iso(a.created_at) as string,
    };
}

function hours(value: unknown): string | null {
    try {
        const h = parseHours(String(value));
        return h === null ? null : formatHours(h);
    } catch (err) {
        if (err instanceof HoursError) throw badRequest(err.message);
        throw err;
    }
}

function holidays(value: unknown): string | null {
    try {
        return parseHolidays(String(value)).join(",") || null;
    } catch (err) {
        if (err instanceof HoursError) throw badRequest(err.message);
        throw err;
    }
}

/** A target in minutes; 0 removes it. */
const minutes = (value: unknown) => (Number(value) > 0 ? Number(value) : null);

type Targets = Pick<
    AccountRow,
    "first_response_minutes" | "resolution_minutes" | "hours" | "holidays"
>;

/**
 * Refuses targets that the business hours can't hold within a year: no ticket could ever get
 * that deadline. (Deadlines are looked for up to 400 days ahead, more than a year from any day.)
 */
function checkTargets(ctx: Ctx, a: Targets): void {
    if (a.hours === null && a.holidays !== null)
        throw badRequest("holidays need business hours: a 24/7 clock never stops");
    const h = accountHours(a);
    if (h === null) return;
    const year = businessTimeBetween(ctx.now(), ctx.now() + 365 * DAY, h);
    const targets = [
        ["firstResponseMinutes", a.first_response_minutes],
        ["resolutionMinutes", a.resolution_minutes],
    ] as const;
    for (const [field, m] of targets) {
        if (m !== null && m * MINUTE > year)
            throw badRequest(
                `${field} is longer than a year of these business hours (at most ${Math.floor(year / MINUTE)} minutes)`,
            );
    }
}

export function listAccounts(ctx: Ctx) {
    const rows = ctx.db.all<AccountRow & { channels: number; open: number }>(
        `SELECT a.*, (SELECT COUNT(*) FROM channels c WHERE c.account_id = a.id) AS channels,
                (SELECT COUNT(*) FROM tickets t WHERE t.account_id = a.id AND t.status <> 'solved') AS open
         FROM accounts a ORDER BY a.name`,
    );
    return { accounts: rows.map(accountJson) };
}

function accountById(ctx: Ctx, id: unknown): AccountRow {
    const a = ctx.db.get<AccountRow>("SELECT * FROM accounts WHERE id = $id", { id: Number(id) });
    if (a === undefined) throw notFound("no such account");
    return a;
}

function uniqueName(ctx: Ctx, name: string, except: number | null): void {
    const other = ctx.db.get<{ id: number }>("SELECT id FROM accounts WHERE name = $n", {
        n: name,
    });
    if (other && other.id !== except) throw conflict(`there is already an account called ${name}`);
}

export function createAccount(ctx: Ctx, v: Viewer, p: P) {
    const name = line(p.name, "name", 1, 80);
    uniqueName(ctx, name, null);
    const targets: Targets = {
        first_response_minutes: minutes(p.firstResponseMinutes),
        resolution_minutes: minutes(p.resolutionMinutes),
        hours: p.hours === undefined ? null : hours(p.hours),
        holidays: p.holidays === undefined ? null : holidays(p.holidays),
    };
    checkTargets(ctx, targets);
    const { id } = ctx.db.run(
        `INSERT INTO accounts (name, first_response_minutes, resolution_minutes, hours, holidays, created_at)
         VALUES ($name, $fr, $res, $hours, $holidays, $now)`,
        {
            name,
            fr: targets.first_response_minutes,
            res: targets.resolution_minutes,
            hours: targets.hours,
            holidays: targets.holidays,
            now: ctx.now(),
        },
    );
    const a = accountById(ctx, id);
    audit(ctx, actorOf(v), "account.created", null, accountJson(a));
    return { account: accountJson(a) };
}

export function updateAccount(ctx: Ctx, v: Viewer, p: P) {
    const a = accountById(ctx, p.account);
    const next = { ...a };
    if (p.name !== undefined) {
        next.name = line(p.name, "name", 1, 80);
        uniqueName(ctx, next.name, a.id);
    }
    if (p.firstResponseMinutes !== undefined)
        next.first_response_minutes = minutes(p.firstResponseMinutes);
    if (p.resolutionMinutes !== undefined) next.resolution_minutes = minutes(p.resolutionMinutes);
    if (p.hours !== undefined) next.hours = hours(p.hours);
    if (p.holidays !== undefined) next.holidays = holidays(p.holidays);
    checkTargets(ctx, next);
    ctx.db.run(
        `UPDATE accounts SET name = $name, first_response_minutes = $fr, resolution_minutes = $res,
           hours = $hours, holidays = $holidays WHERE id = $id`,
        {
            id: a.id,
            name: next.name,
            fr: next.first_response_minutes,
            res: next.resolution_minutes,
            hours: next.hours,
            holidays: next.holidays,
        },
    );
    audit(ctx, actorOf(v), "account.updated", null, {
        id: a.id,
        before: accountJson(a),
        after: accountJson(next),
    });
    return { account: accountJson(accountById(ctx, a.id)) };
}

// --- channels --------------------------------------------------------------------------------

interface ChannelInfo {
    name: string;
    shared: boolean;
    member: boolean;
}

/** What Slack says about a channel (conversations.info), or null without a Slack connection. */
async function channelInfo(ctx: Ctx, channel: string): Promise<ChannelInfo | null> {
    if (ctx.slack === null) return null;
    try {
        const r = await ctx.slack.call("conversations.info", { channel });
        const c = (r.channel ?? {}) as Record<string, unknown>;
        return {
            name: typeof c.name === "string" ? c.name : "",
            // is_ext_shared: shared with another organisation. is_shared alone also covers
            // channels shared between workspaces of one Enterprise organisation.
            shared: c.is_ext_shared === true || c.is_pending_ext_shared === true,
            member: c.is_member === true,
        };
    } catch (err) {
        if (err instanceof SlackError && err.code === "channel_not_found")
            throw badRequest(
                `Slack doesn't know channel ${channel}, or the bot can't see it (invite the bot to private channels first)`,
            );
        throw badRequest(`Slack could not describe channel ${channel}: ${(err as Error).message}`);
    }
}

export function listChannels(ctx: Ctx) {
    return {
        channels: ctx.db
            .all<{
                id: string;
                name: string;
                account_id: number;
                account: string;
                created_at: number;
            }>(
                `SELECT c.id, c.name, c.account_id, a.name AS account, c.created_at
                 FROM channels c JOIN accounts a ON a.id = c.account_id ORDER BY a.name, c.name`,
            )
            .map((c) => ({
                id: c.id,
                name: c.name,
                account: { id: c.account_id, name: c.account },
                createdAt: iso(c.created_at) as string,
            })),
    };
}

export async function addChannelPre(ctx: Ctx, _v: Viewer, p: P) {
    return channelInfo(ctx, slackChannelId(p.channel));
}

export function addChannel(ctx: Ctx, v: Viewer, p: P, info: ChannelInfo | null) {
    const id = slackChannelId(p.channel);
    const account = accountById(ctx, p.account);
    if (setting(ctx, "alertChannel") === id)
        throw badRequest(
            "this is your internal alert channel; it can't also be a customer channel",
        );
    if (ctx.db.get("SELECT 1 FROM channels WHERE id = $id", { id }))
        throw conflict("this channel is already a customer channel; remove it first to move it");
    ctx.db.run(
        "INSERT INTO channels (id, account_id, name, created_at) VALUES ($id, $a, $name, $now)",
        { id, a: account.id, name: info?.name ?? "", now: ctx.now() },
    );
    audit(ctx, actorOf(v), "channel.added", null, { channel: id, account: account.id });
    const warnings: string[] = [];
    if (info === null) warnings.push("Slack is not connected, so the channel was not checked.");
    else {
        if (!info.member)
            warnings.push("The bot is not in this channel yet: invite it with /invite.");
        if (!info.shared)
            warnings.push(
                "This channel is not shared with another organisation; only messages from guests will become tickets.",
            );
    }
    return {
        channel: { id, name: info?.name ?? "", account: { id: account.id, name: account.name } },
        warnings,
    };
}

export function removeChannel(ctx: Ctx, v: Viewer, p: P) {
    const id = slackChannelId(p.channel);
    if (ctx.db.run("DELETE FROM channels WHERE id = $id", { id }).changes === 0)
        throw notFound("that is not a customer channel");
    audit(ctx, actorOf(v), "channel.removed", null, { channel: id });
    return { removed: id };
}

// --- people ----------------------------------------------------------------------------------

export function userJson(u: UserRow) {
    return {
        id: u.id,
        slackUserId: u.slack_user_id,
        name: u.name,
        role: u.role,
        active: u.active === 1,
        createdAt: iso(u.created_at) as string,
    };
}

export function listUsers(ctx: Ctx) {
    return {
        users: ctx.db.all<UserRow>("SELECT * FROM users ORDER BY active DESC, name").map(userJson),
    };
}

/** Looks a member up in Slack and refuses anyone outside your organisation. */
export async function memberPre(ctx: Ctx, _v: Viewer, p: P): Promise<string | null> {
    const id = slackUserId(p.slackUser);
    if (ctx.slack === null) return null;
    if (ctx.db.meta("team_id") === null) await learnWorkspace(ctx);
    const person = await lookupPerson(ctx, id);
    if (person === null) throw badRequest(`Slack doesn't know member ${id}`);
    const enterprise = ctx.db.meta("enterprise_id");
    const ours =
        person.guest === 0 &&
        person.bot === 0 &&
        ((person.team_id !== null && internalTeams(ctx).has(person.team_id)) ||
            (enterprise !== null && person.enterprise_id === enterprise));
    if (!ours) throw badRequest(`${person.name} is not a member of your own organisation`);
    return person.name;
}

function createUser(ctx: Ctx, v: Viewer, slackId: string, name: string, role: string): UserRow {
    const { id } = ctx.db.run(
        "INSERT INTO users (slack_user_id, name, role, created_at) VALUES ($s, $n, $r, $now)",
        { s: slackId, n: name, r: role, now: ctx.now() },
    );
    const u = userById(ctx, id) as UserRow;
    audit(ctx, actorOf(v), "user.added", null, userJson(u));
    return u;
}

export function addUser(ctx: Ctx, v: Viewer, p: P, slackName: string | null) {
    const slackId = slackUserId(p.slackUser);
    if (userBySlackId(ctx, slackId)) throw conflict("this person can already use owlbox");
    const name = p.name !== undefined ? line(p.name, "name", 1, 80) : (slackName ?? slackId);
    return { user: userJson(createUser(ctx, v, slackId, name, String(p.role ?? "agent"))) };
}

export function updateUser(ctx: Ctx, v: Viewer, p: P) {
    const u = userById(ctx, Number(p.user));
    if (u === null) throw notFound("no such person");
    const role = (p.role as string | undefined) ?? u.role;
    const active = p.active === undefined ? u.active : p.active ? 1 : 0;
    const admins = ctx.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND id <> $id",
        { id: u.id },
    ) as { n: number };
    if (
        u.role === "admin" &&
        u.active === 1 &&
        (role !== "admin" || active === 0) &&
        admins.n === 0
    )
        throw conflict("owlbox needs at least one active admin");
    ctx.db.run("UPDATE users SET role = $r, active = $a WHERE id = $id", {
        id: u.id,
        r: role,
        a: active,
    });
    if (active === 0) {
        ctx.db.run("DELETE FROM sessions WHERE user_id = $id", { id: u.id });
        ctx.db.run("DELETE FROM api_tokens WHERE user_id = $id", { id: u.id });
        ctx.db.run(
            "UPDATE tickets SET assignee_id = NULL WHERE assignee_id = $id AND status <> 'solved'",
            {
                id: u.id,
            },
        );
    }
    const after = userById(ctx, u.id) as UserRow;
    audit(ctx, actorOf(v), "user.updated", null, { before: userJson(u), after: userJson(after) });
    return { user: userJson(after) };
}

export function getMe(_ctx: Ctx, v: Viewer) {
    return { user: v.user ? userJson(v.user) : null, operator: v.operator };
}

/** A one-time sign-in link, for the first admin or anyone Sign in with Slack can't reach. */
export function createLoginLink(ctx: Ctx, v: Viewer, p: P, slackName: string | null) {
    const slackId = slackUserId(p.slackUser);
    let u = userBySlackId(ctx, slackId);
    if (u === null) {
        const name = p.name !== undefined ? line(p.name, "name", 1, 80) : (slackName ?? slackId);
        u = createUser(ctx, v, slackId, name, String(p.role ?? "admin"));
    } else if (u.active !== 1) {
        throw conflict(`${u.name} is deactivated; reactivate them first`);
    }
    const token = ctx.auth.createLoginLink(u.id);
    audit(ctx, actorOf(v), "user.login_link", null, { user: u.id });
    return {
        url: `${ctx.baseUrl}/auth/link?token=${token}`,
        expiresAt: iso(ctx.now() + 15 * 60_000) as string,
        user: userJson(u),
    };
}

// --- API tokens ------------------------------------------------------------------------------

export function listApiTokens(ctx: Ctx, v: Viewer) {
    const user = requireUser(v);
    return {
        tokens: ctx.db
            .all<{ id: number; label: string; created_at: number; last_used_at: number | null }>(
                "SELECT id, label, created_at, last_used_at FROM api_tokens WHERE user_id = $u ORDER BY id",
                { u: user.id },
            )
            .map((t) => ({
                id: t.id,
                label: t.label,
                createdAt: iso(t.created_at) as string,
                lastUsedAt: iso(t.last_used_at),
            })),
    };
}

export function createApiToken(ctx: Ctx, v: Viewer, p: P) {
    const user = requireUser(v);
    const label = line(p.label, "label", 1, 60);
    const { id, token } = ctx.auth.createApiToken(user.id, label);
    audit(ctx, actorOf(v), "token.created", null, { id, label });
    return { id, label, token };
}

export function revokeApiToken(ctx: Ctx, v: Viewer, p: P) {
    const user = requireUser(v);
    const r = ctx.db.run("DELETE FROM api_tokens WHERE id = $id AND user_id = $u", {
        id: Number(p.token),
        u: user.id,
    });
    if (r.changes === 0) throw notFound("no such token");
    audit(ctx, actorOf(v), "token.revoked", null, { id: Number(p.token) });
    return { removed: Number(p.token) };
}

// --- settings --------------------------------------------------------------------------------

export function getSettings(ctx: Ctx) {
    return {
        alertChannel: setting(ctx, "alertChannel"),
        digestTime: setting(ctx, "digestTime"),
        timeZone: timeZone(ctx),
        githubRepo: setting(ctx, "githubRepo"),
        linearTeam: setting(ctx, "linearTeam"),
        slack: {
            configured: ctx.slack !== null,
            socket: ctx.socket.state,
            teamId: ctx.db.meta("team_id"),
            botUserId: ctx.db.meta("bot_user_id"),
        },
        signInWithSlack: ctx.secrets.slackClientId !== null && ctx.baseUrl.startsWith("https://"),
        tokens: { github: ctx.secrets.github !== null, linear: ctx.secrets.linear !== null },
        failedMessages: (
            ctx.db.get<{ n: number }>(
                "SELECT COUNT(*) AS n FROM outbox WHERE sent_at IS NULL AND attempts >= 8",
            ) as {
                n: number;
            }
        ).n,
    };
}

export async function updateSettingsPre(ctx: Ctx, _v: Viewer, p: P): Promise<null> {
    if (typeof p.alertChannel !== "string" || p.alertChannel.trim() === "") return null;
    const id = slackChannelId(p.alertChannel);
    if (ctx.slack === null)
        throw badRequest(
            "connect Slack first, so owlbox can check that the alert channel is not shared with a customer",
        );
    const info = (await channelInfo(ctx, id)) as ChannelInfo;
    if (info.shared)
        throw badRequest(
            "this channel is shared with another organisation; alerts and the digest name every customer, so they must go to an internal channel",
        );
    return null;
}

export function updateSettings(ctx: Ctx, v: Viewer, p: P) {
    const before = getSettings(ctx);
    const value = (name: keyof typeof SETTINGS, check: (s: string) => string) => {
        const raw = p[name];
        if (raw === undefined) return;
        const s = String(raw).trim();
        ctx.db.setMeta(SETTINGS[name], s === "" ? null : check(s));
    };
    value("alertChannel", (s) => {
        const id = slackChannelId(s);
        if (ctx.db.get("SELECT 1 FROM channels WHERE id = $id", { id }))
            throw badRequest("this is a customer channel; alerts must go to an internal channel");
        return id;
    });
    value("digestTime", (s) => {
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) throw badRequest("digestTime looks like 09:00");
        return s;
    });
    value("timeZone", (s) => {
        if (!validTimeZone(s)) throw badRequest(`${s} is not a time zone such as Europe/Berlin`);
        return s;
    });
    value("githubRepo", (s) => {
        if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(s))
            throw badRequest("githubRepo looks like owner/repository");
        return s;
    });
    value("linearTeam", (s) => {
        if (!/^[A-Za-z0-9-]{1,64}$/.test(s)) throw badRequest("linearTeam is a Linear team ID");
        return s;
    });
    const after = getSettings(ctx);
    audit(ctx, actorOf(v), "settings.updated", null, {
        before: { ...before, slack: undefined, tokens: undefined },
        after: { ...after, slack: undefined, tokens: undefined },
    });
    return after;
}

// --- audit and digest ------------------------------------------------------------------------

export function listAudit(ctx: Ctx, _v: Viewer, p: P) {
    const limit = Number(p.limit ?? 100);
    const rows = ctx.db.all<{
        id: number;
        at: number;
        actor: string;
        actor_name: string;
        action: string;
        ticket_id: number | null;
        detail: string;
    }>(
        `SELECT * FROM audit WHERE ($t IS NULL OR ticket_id = $t) ORDER BY id DESC LIMIT $limit OFFSET $offset`,
        {
            t: p.ticket === undefined ? null : Number(p.ticket),
            limit: limit + 1,
            offset: Number(p.offset ?? 0),
        },
    );
    return {
        entries: rows.slice(0, limit).map((r) => ({
            id: r.id,
            at: iso(r.at) as string,
            actor: { id: r.actor, name: r.actor_name },
            action: r.action,
            ticketId: r.ticket_id,
            detail: JSON.parse(r.detail) as Record<string, unknown>,
        })),
        hasMore: rows.length > limit,
    };
}

export function sendDigest(ctx: Ctx, v: Viewer) {
    const channel = setting(ctx, "alertChannel");
    if (!channel) throw badRequest("set an alert channel first");
    const text = digestText(ctx);
    queueDigest(ctx, channel);
    audit(ctx, actorOf(v), "digest.sent", null, { channel });
    return { channel, text };
}
