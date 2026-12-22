import type { Principal } from "../src/api.ts";
import { type App, NO_SECRETS, openApp } from "../src/app.ts";
import type { Secrets } from "../src/config.ts";
import type { FetchLike } from "../src/core/context.ts";
import { handleEnvelope } from "../src/slack/events.ts";
import { FakeSlack, HOME } from "./slack-fixtures.ts";

export const BASE = "https://support.example.com";

/** API answers in tests: their shapes are asserted, not declared. */
// biome-ignore lint/suspicious/noExplicitAny: tests read answers by asserting on them
type Answer = any;
export const OPERATOR: Principal = { kind: "operator" };
export const ANON: Principal = { kind: "anonymous" };

export interface World {
    app: App;
    slack: FakeSlack;
    now: { ms: number };
    logs: string[];
    admin: Principal & { userId: number };
    agent: Principal & { userId: number };
    /** Account IDs by name. */
    acme: number;
    beta: number;
    call: (
        who: Principal,
        op: string,
        params?: Record<string, unknown>,
    ) => Promise<{ status: number; data: Answer }>;
    send: (envelope: unknown) => Promise<string>;
    outbox: () => {
        kind: string;
        channel: string | null;
        text: string;
        ticket_id: number | null;
        sent_at: number | null;
    }[];
}

/**
 * A server for the "Home" Slack workspace with two customer accounts (Acme in CACME0001, Beta
 * in CBETA0001), an internal alert channel, an admin and an agent, on an in-memory database
 * with a clock the test moves. Wednesday 10 June 2026, 08:00 UTC.
 */
export async function world(
    o: { secrets?: Partial<Secrets>; fetch?: FetchLike } = {},
): Promise<World> {
    const now = { ms: Date.UTC(2026, 5, 10, 8) };
    const slack = new FakeSlack(() => now.ms);
    const logs: string[] = [];
    const app = openApp({
        dbPath: ":memory:",
        baseUrl: BASE,
        now: () => now.ms,
        slack,
        secrets: { ...NO_SECRETS, ...o.secrets },
        ...(o.fetch ? { fetch: o.fetch } : {}),
        log: (m) => logs.push(m),
    });
    app.db.setMeta("team_id", HOME);
    const call: World["call"] = async (who, op, params = {}) =>
        (await app.api.call(who, "203.0.113.9", op, params)) as { status: number; data: Answer };
    const ok = async (r: Promise<{ status: number; data: Answer }>) => {
        const res = await r;
        if (res.status >= 400) throw new Error(`setup failed: ${JSON.stringify(res.data)}`);
        return res.data;
    };
    const acme = (
        await ok(
            call(OPERATOR, "createAccount", {
                name: "Acme",
                firstResponseMinutes: 60,
                resolutionMinutes: 480,
            }),
        )
    ).account.id;
    const beta = (await ok(call(OPERATOR, "createAccount", { name: "Beta" }))).account.id;
    await ok(call(OPERATOR, "addChannel", { channel: "CACME0001", account: acme }));
    await ok(call(OPERATOR, "addChannel", { channel: "CBETA0001", account: beta }));
    await ok(call(OPERATOR, "updateSettings", { alertChannel: "CALERT001" }));
    const admin = (await ok(call(OPERATOR, "addUser", { slackUser: "UADMIN001", role: "admin" })))
        .user.id;
    const agent = (await ok(call(OPERATOR, "addUser", { slackUser: "UAGENT001", role: "agent" })))
        .user.id;
    slack.calls.length = 0;
    return {
        app,
        slack,
        now,
        logs,
        admin: { kind: "user", userId: admin, via: "token" },
        agent: { kind: "user", userId: agent, via: "token" },
        acme,
        beta,
        call,
        send: (env) => handleEnvelope(app.ctx, env),
        outbox: () =>
            app.db.all("SELECT kind, channel, text, ticket_id, sent_at FROM outbox ORDER BY id"),
    };
}

export function tickets(w: World): Answer[] {
    return w.app.db.all("SELECT * FROM tickets ORDER BY id");
}

/** A browser with a cookie jar, talking to the server's handler directly (no port is bound). */
export class Browser {
    readonly cookies = new Map<string, string>();
    readonly app: App;
    readonly ip: string;
    lastHtml = "";

    constructor(app: App, ip = "198.51.100.7") {
        this.app = app;
        this.ip = ip;
    }

    async request(path: string, init: RequestInit = {}): Promise<Response> {
        const headers = new Headers(init.headers);
        if (this.cookies.size > 0)
            headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
        const res = await this.app.web.handle(
            new Request(`${BASE}${path}`, { ...init, headers }),
            this.ip,
        );
        for (const c of res.headers.getSetCookie()) {
            const [pair] = c.split(";");
            const i = (pair as string).indexOf("=");
            const name = (pair as string).slice(0, i);
            if (/Max-Age=0/.test(c)) this.cookies.delete(name);
            else this.cookies.set(name, (pair as string).slice(i + 1));
        }
        return res;
    }

    async get(path: string): Promise<Response> {
        const res = await this.request(path);
        if ((res.headers.get("content-type") ?? "").startsWith("text/html"))
            this.lastHtml = await res.clone().text();
        return res;
    }

    csrf(): string {
        const m = /name="_csrf" value="([^"]+)"/.exec(this.lastHtml);
        if (!m) throw new Error("no CSRF token on the last page");
        return m[1] as string;
    }

    post(path: string, form: Record<string, string>, headers: Record<string, string> = {}) {
        return this.request(path, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
            body: new URLSearchParams(form).toString(),
        });
    }

    /** Runs an API operation through a page form, the way a person clicking a button does. */
    async act(op: string, fields: Record<string, string>, from = "/") {
        await this.get(from);
        return this.post("/do", { _op: op, _csrf: this.csrf(), _back: from, ...fields });
    }
}

/** Signs a browser in with a one-time link, as the first admin does. */
export async function signIn(b: Browser, w: World, slackUser: string): Promise<void> {
    const r = await w.call(OPERATOR, "createLoginLink", { slackUser });
    if (r.status >= 400) throw new Error(JSON.stringify(r.data));
    const path = new URL(r.data.url).pathname + new URL(r.data.url).search;
    await b.get(path);
    const token = new URL(r.data.url).searchParams.get("token") as string;
    const done = await b.post("/auth/link", { _csrf: b.csrf(), token });
    if (done.status !== 303) throw new Error(`sign-in failed: ${done.status}`);
}
