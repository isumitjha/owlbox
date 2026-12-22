import { Api } from "./api.ts";
import { Auth } from "./auth.ts";
import type { Secrets } from "./config.ts";
import type { Ctx, FetchLike } from "./core/context.ts";
import { Db } from "./db.ts";
import { Limiter } from "./limits.ts";
import type { SlackClient } from "./slack/api.ts";
import { redact } from "./text.ts";
import { Web } from "./web.ts";

export interface App {
    db: Db;
    ctx: Ctx;
    api: Api;
    web: Web;
}

export const NO_SECRETS: Secrets = {
    slackBot: null,
    slackApp: null,
    slackClientId: null,
    slackClientSecret: null,
    github: null,
    linear: null,
};

export function openApp(o: {
    dbPath: string;
    baseUrl: string;
    now?: () => number;
    slack?: SlackClient | null;
    secrets?: Secrets;
    fetch?: FetchLike;
    extraTeams?: string[];
    log?: (m: string) => void;
}): App {
    const now = o.now ?? Date.now;
    const db = new Db(o.dbPath);
    const log = o.log ?? (() => {});
    const ctx: Ctx = {
        db,
        auth: new Auth(db, now),
        limiter: new Limiter(now),
        baseUrl: o.baseUrl,
        now,
        slack: o.slack ?? null,
        secrets: o.secrets ?? NO_SECRETS,
        fetch: o.fetch ?? fetch,
        extraTeams: o.extraTeams ?? [],
        socket: { state: o.slack ? "not started" : "off" },
        channelChecks: new Map(),
        // Every log line passes through here, so a token can never reach the log.
        log: (m) => log(redact(m)),
    };
    const api = new Api(ctx);
    return { db, ctx, api, web: new Web(api) };
}
