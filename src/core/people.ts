import { cleanLine, clip } from "../text.ts";
import type { Ctx } from "./context.ts";

const FRESH_MS = 24 * 3_600_000;

export interface Person {
    slack_user_id: string;
    team_id: string | null;
    enterprise_id: string | null;
    name: string;
    guest: number;
    bot: number;
    fetched_at: number;
}

export function cachedPerson(ctx: Ctx, id: string): Person | null {
    return ctx.db.get<Person>("SELECT * FROM people WHERE slack_user_id = $id", { id }) ?? null;
}

/** A display name for a Slack member: what Slack told us, or the member ID. */
export function nameOf(ctx: Ctx, id: string): string {
    return cachedPerson(ctx, id)?.name ?? id;
}

/** Names for the mrkdwn renderer: only members we know, so unknown IDs stay as they are. */
export const names = (ctx: Ctx) => (id: string) => cachedPerson(ctx, id)?.name ?? null;

/**
 * What Slack says about a member (users.info, scope users:read), cached for a day. Guests
 * (is_restricted, is_ultra_restricted) are recorded so they never count as your own staff.
 * Returns the cached answer, however old, when Slack can't be asked.
 */
export async function lookupPerson(ctx: Ctx, id: string): Promise<Person | null> {
    const cached = cachedPerson(ctx, id);
    if (cached && ctx.now() - cached.fetched_at < FRESH_MS) return cached;
    if (ctx.slack === null) return cached;
    try {
        return remember(ctx, id, await ctx.slack.call("users.info", { user: id }));
    } catch (err) {
        ctx.log(`could not look up Slack member ${id}: ${(err as Error).message}`);
        return cached;
    }
}

function remember(ctx: Ctx, id: string, answer: Record<string, unknown>): Person {
    const u = (answer.user ?? {}) as Record<string, unknown>;
    const profile = (u.profile ?? {}) as Record<string, unknown>;
    const ent = (u.enterprise_user ?? {}) as Record<string, unknown>;
    const raw =
        [profile.display_name, profile.real_name, u.real_name, u.name].find(
            (s) => typeof s === "string" && s.trim() !== "",
        ) ?? id;
    const person: Person = {
        slack_user_id: id,
        team_id: typeof u.team_id === "string" ? u.team_id : null,
        enterprise_id: typeof ent.enterprise_id === "string" ? ent.enterprise_id : null,
        name: clip(cleanLine(String(raw)), 80) || id,
        guest: u.is_restricted === true || u.is_ultra_restricted === true ? 1 : 0,
        bot: u.is_bot === true ? 1 : 0,
        fetched_at: ctx.now(),
    };
    ctx.db.run(
        `INSERT INTO people (slack_user_id, team_id, enterprise_id, name, guest, bot, fetched_at)
         VALUES ($id, $team, $ent, $name, $guest, $bot, $at)
         ON CONFLICT (slack_user_id) DO UPDATE SET team_id = excluded.team_id,
           enterprise_id = excluded.enterprise_id,
           name = excluded.name, guest = excluded.guest, bot = excluded.bot,
           fetched_at = excluded.fetched_at`,
        {
            id,
            team: person.team_id,
            ent: person.enterprise_id,
            name: person.name,
            guest: person.guest,
            bot: person.bot,
            at: person.fetched_at,
        },
    );
    return person;
}

/**
 * Learns which workspace (and Enterprise organisation) the bot belongs to, with auth.test, so
 * owlbox can tell your people from customers. Returns the team ID, or null without Slack.
 */
export async function learnWorkspace(ctx: Ctx): Promise<string | null> {
    if (ctx.slack === null) return ctx.db.meta("team_id");
    const r = await ctx.slack.call("auth.test");
    const text = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
    ctx.db.setMeta("team_id", text(r.team_id));
    ctx.db.setMeta("bot_user_id", text(r.user_id));
    ctx.db.setMeta("enterprise_id", text(r.enterprise_id));
    return text(r.team_id);
}
