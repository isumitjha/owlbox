import type { Api, CallResult, Principal } from "./api.ts";
import { localPath, newSecret } from "./auth.ts";
import { audit, internalTeams, timeZone, userById, userBySlackId } from "./core/context.ts";
import { ipKey } from "./limits.ts";
import { buildOpenApi } from "./openapi.ts";
import { BY_NAME, isChange } from "./operations.ts";
import * as pages from "./pages.ts";
import { authorizeUrl, finishSignIn, OidcError } from "./slack/oidc.ts";
import { STYLE } from "./style.ts";

const SECURITY_HEADERS: Record<string, string> = {
    // No scripts at all; styles only from this server; forms only post back here.
    "content-security-policy":
        "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
};

interface Visit {
    req: Request;
    url: URL;
    ip: string;
    cookies: Map<string, string>;
    setCookies: string[];
    csrfSeed: string;
}

function parseCookies(header: string | null): Map<string, string> {
    const out = new Map<string, string>();
    for (const part of (header ?? "").split(";")) {
        const i = part.indexOf("=");
        if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
    return out;
}

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json; charset=utf-8", ...headers },
    });

const page = (status: number, body: string) =>
    new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

const redirect = (to: string) => new Response(null, { status: 303, headers: { location: to } });

const csvFile = (body: string) =>
    new Response(body, {
        headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": 'attachment; filename="tickets.csv"',
        },
    });

const OIDC_MS = 10 * 60_000;

/**
 * Every route: the JSON API, the inbox pages, the form posts behind them, sign-in and the
 * health check. Pages and forms call the same API operations as any other client.
 */
export class Web {
    private readonly api: Api;
    private readonly secure: boolean;
    private readonly origin: string;
    private readonly openapi: string;

    constructor(api: Api) {
        this.api = api;
        this.origin = new URL(api.ctx.baseUrl).origin;
        this.secure = this.origin.startsWith("https:");
        this.openapi = JSON.stringify(buildOpenApi(api.ctx.baseUrl), null, 2);
    }

    private get ctx() {
        return this.api.ctx;
    }

    /** `__Host-` cookies can't be set by subdomains or over plain HTTP. */
    private cookieName(base: string): string {
        return this.secure ? `__Host-${base}` : base;
    }

    private cookie(base: string, value: string, maxAgeSeconds: number): string {
        return `${this.cookieName(base)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${this.secure ? "; Secure" : ""}`;
    }

    async handle(req: Request, ip: string): Promise<Response> {
        let res: Response;
        const cookies = parseCookies(req.headers.get("cookie"));
        const seed = cookies.get(this.cookieName("ob_csrf"));
        const visit: Visit = {
            req,
            url: new URL(req.url),
            ip,
            cookies,
            setCookies: [],
            csrfSeed: seed && /^[\w-]{20,100}$/.test(seed) ? seed : "",
        };
        try {
            res = await this.route(visit);
        } catch (err) {
            this.ctx.log(
                `request failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
            );
            res = new Response("Something went wrong.", {
                status: 500,
                headers: { "content-type": "text/plain" },
            });
        }
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
        if (this.secure) res.headers.set("strict-transport-security", "max-age=31536000");
        if (!res.headers.has("cache-control")) res.headers.set("cache-control", "no-store");
        for (const c of visit.setCookies) res.headers.append("set-cookie", c);
        return res;
    }

    private async route(v: Visit): Promise<Response> {
        const path = v.url.pathname;
        const method = v.req.method === "HEAD" ? "GET" : v.req.method;
        if (path === "/healthz") return this.health();
        if (path === "/static/style.css")
            return new Response(STYLE, {
                headers: {
                    "content-type": "text/css; charset=utf-8",
                    "cache-control": "public, max-age=3600",
                },
            });
        if (path === "/openapi.json")
            return new Response(this.openapi, {
                headers: { "content-type": "application/json; charset=utf-8" },
            });
        if (path.startsWith("/api/")) return this.apiRequest(v, method, path);
        if (path === "/auth/slack" && method === "GET") return this.startSlack(v);
        if (path === "/auth/slack/callback" && method === "GET") return this.finishSlack(v);
        if (path === "/auth/link") return this.loginLink(v, method);
        if (path === "/logout") return method === "POST" ? this.logout(v) : redirect("/");
        if (path === "/do") return method === "POST" ? this.formPost(v) : redirect("/");

        const principal = this.principal(v);
        const me = principal.kind === "user" ? userById(this.ctx, principal.userId) : null;
        const c: pages.Chrome = {
            user: me ? { id: me.id, name: me.name, role: me.role } : null,
            csrf: this.csrf(v),
            path: path + v.url.search,
            timeZone: timeZone(this.ctx),
            now: this.ctx.now(),
        };
        if (path === "/login" && method === "GET") {
            if (me) return redirect("/");
            return page(
                200,
                pages.loginPage(c, this.slackSignIn(), localPath(v.url.searchParams.get("next"))),
            );
        }
        if (method !== "GET")
            return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
        if (me === null) return redirect(`/login?next=${encodeURIComponent(path + v.url.search)}`);
        const get = (op: string, params: Record<string, unknown> = {}) =>
            this.api.call(principal, v.ip, op, params, true);
        const data = async <T>(op: string, params: Record<string, unknown> = {}) =>
            (await get(op, params)).data as T;
        const fail = (r: CallResult) =>
            page(
                r.status,
                pages.messagePage(
                    c,
                    r.status === 404 ? "Not found" : "That didn't work",
                    (r.data as { error: string }).error,
                ),
            );

        if (path === "/" || path === "/tickets.csv") {
            const q = v.url.searchParams;
            const filters: Record<string, string> = {};
            for (const k of ["account", "status", "assignee", "breached", "q", "since", "until"]) {
                const val = q.get(k);
                if (val) filters[k] = val;
            }
            if (path === "/tickets.csv") {
                const r = await get("exportTickets", filters);
                return r.status === 200 ? csvFile((r.data as { csv: string }).csv) : fail(r);
            }
            const offset = Math.max(0, Math.min(1_000_000, Number(q.get("offset")) || 0));
            const list = await get("listTickets", { ...filters, offset: String(offset) });
            if (list.status !== 200) return fail(list);
            const { tickets, hasMore } = list.data as Pick<pages.InboxData, "tickets" | "hasMore">;
            return page(
                200,
                pages.inboxPage(c, {
                    tickets,
                    hasMore,
                    filters,
                    offset,
                    accounts: (await data<{ accounts: pages.AccountJson[] }>("listAccounts"))
                        .accounts,
                    users: (await data<{ users: pages.UserJson[] }>("listUsers")).users,
                }),
            );
        }
        const ticket = /^\/tickets\/(\d{1,15})$/.exec(path);
        if (ticket) {
            const r = await get("getTicket", { ticket: ticket[1] });
            if (r.status !== 200) return fail(r);
            return page(
                200,
                pages.ticketPage(c, {
                    ...(r.data as Omit<pages.TicketPageData, "users">),
                    users: (await data<{ users: pages.UserJson[] }>("listUsers")).users,
                }),
            );
        }
        if (path === "/me") {
            return page(
                200,
                pages.profilePage(
                    c,
                    (await data<{ tokens: pages.TokenJson[] }>("listApiTokens")).tokens,
                ),
            );
        }
        if (path === "/settings" || path === "/audit") {
            if (me.role !== "admin")
                return page(
                    403,
                    pages.messagePage(c, "Admins only", "Only admins can open this page."),
                );
            if (path === "/audit") {
                const offset = Math.max(0, Number(v.url.searchParams.get("offset")) || 0);
                return page(
                    200,
                    pages.auditPage(
                        c,
                        await data<pages.AuditData>("listAudit", { offset: String(offset) }),
                        offset,
                    ),
                );
            }
            return page(
                200,
                pages.settingsPage(c, {
                    settings: await data<pages.SettingsJson>("getSettings"),
                    accounts: (await data<{ accounts: pages.AccountJson[] }>("listAccounts"))
                        .accounts,
                    channels: (await data<{ channels: pages.ChannelJson[] }>("listChannels"))
                        .channels,
                    users: (await data<{ users: pages.UserJson[] }>("listUsers")).users,
                }),
            );
        }
        return page(404, pages.messagePage(c, "Not found", "There is no such page."));
    }

    private health(): Response {
        try {
            this.ctx.db.get("SELECT 1");
            return json(200, { status: "ok" });
        } catch {
            return json(503, { status: "unavailable" });
        }
    }

    // --- callers and CSRF -------------------------------------------------------------------

    private sessionToken(v: Visit): string | undefined {
        return v.cookies.get(this.cookieName("ob_session"));
    }

    private principal(v: Visit): Principal {
        const userId = this.ctx.auth.sessionUser(this.sessionToken(v));
        return userId === null ? { kind: "anonymous" } : { kind: "user", userId, via: "session" };
    }

    /** A token for this browser's forms, bound to its CSRF cookie and its session. */
    private csrf(v: Visit): string {
        if (v.csrfSeed === "") {
            v.csrfSeed = newSecret(24);
            v.setCookies.push(this.cookie("ob_csrf", v.csrfSeed, 400 * 86_400));
        }
        return this.ctx.auth.sign("csrf", `${v.csrfSeed}\u0000${this.sessionToken(v) ?? ""}`);
    }

    private csrfValid(v: Visit, token: string | null): boolean {
        if (v.csrfSeed === "" || token === null) return false;
        return this.ctx.auth.checkSigned(
            "csrf",
            `${v.csrfSeed}\u0000${this.sessionToken(v) ?? ""}`,
            token,
        );
    }

    /** Browsers say where a form or request came from; anything from another site is refused. */
    private sameOrigin(v: Visit): boolean {
        const origin = v.req.headers.get("origin");
        return origin === null || origin === this.origin;
    }

    private limited(v: Visit): Response | null {
        try {
            this.ctx.limiter.take("signIn", ipKey(v.ip));
            return null;
        } catch {
            return new Response("Too many sign-in attempts; try again later.", {
                status: 429,
                headers: { "content-type": "text/plain", "retry-after": "900" },
            });
        }
    }

    // --- the JSON API -----------------------------------------------------------------------

    private async apiRequest(v: Visit, method: string, path: string): Promise<Response> {
        const found = this.api.match(method, path);
        if (found === null) return json(404, { error: "no such API route" });
        if (found === "method") return json(405, { error: "method not allowed" });
        const { op, params } = found;
        const raw: Record<string, unknown> = { ...params };
        let principal: Principal;
        const auth = v.req.headers.get("authorization");
        if (auth !== null) {
            const userId = auth.startsWith("Bearer ")
                ? this.ctx.auth.apiTokenUser(auth.slice(7).trim())
                : null;
            if (userId === null)
                return json(401, { error: "invalid API token" }, { "www-authenticate": "Bearer" });
            principal = { kind: "user", userId, via: "token" };
        } else {
            principal = this.principal(v);
        }
        if (principal.kind === "user") {
            try {
                this.ctx.limiter.take("api", String(principal.userId));
            } catch {
                return json(
                    429,
                    { error: "too many requests; try again later" },
                    { "retry-after": "60" },
                );
            }
        }
        if (isChange(op)) {
            if (!this.sameOrigin(v))
                return json(403, { error: "cross-origin requests are not accepted" });
            // Browser sessions need the page's CSRF token; API tokens are not sent by browsers.
            if (
                principal.kind === "user" &&
                principal.via === "session" &&
                !this.csrfValid(v, v.req.headers.get("x-csrf-token"))
            )
                return json(403, { error: "missing or wrong x-csrf-token header" });
            const body = await v.req.text();
            if (body.trim() !== "") {
                // A form on another site can't send JSON without asking first, and we never say yes.
                if (!(v.req.headers.get("content-type") ?? "").startsWith("application/json"))
                    return json(415, { error: "send JSON with content-type application/json" });
                let parsed: unknown;
                try {
                    parsed = JSON.parse(body);
                } catch {
                    return json(400, { error: "the body is not valid JSON" });
                }
                if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
                    return json(400, { error: "the body must be a JSON object" });
                for (const [k, val] of Object.entries(parsed)) {
                    if (k === "__proto__")
                        return json(400, { error: "unknown parameter __proto__" });
                    if (!Object.hasOwn(params, k)) raw[k] = val;
                }
            }
            for (const [k, val] of v.url.searchParams) {
                if (k !== "dryRun") return json(400, { error: `unknown query parameter ${k}` });
                raw.dryRun = val === "true";
            }
        } else {
            for (const [k, val] of v.url.searchParams) {
                if (k === "__proto__") return json(400, { error: "unknown parameter __proto__" });
                if (!Object.hasOwn(params, k)) raw[k] = val;
            }
        }
        const r = await this.api.call(principal, v.ip, op.name, raw);
        if (op.result === "Csv" && r.status === 200)
            return csvFile((r.data as { csv: string }).csv);
        return json(r.status, r.data, r.retryAfter ? { "retry-after": String(r.retryAfter) } : {});
    }

    // --- forms ------------------------------------------------------------------------------

    private async form(v: Visit): Promise<URLSearchParams | null> {
        if (
            !(v.req.headers.get("content-type") ?? "").startsWith(
                "application/x-www-form-urlencoded",
            )
        )
            return null;
        return new URLSearchParams(await v.req.text());
    }

    private chromeFor(v: Visit): pages.Chrome {
        const p = this.principal(v);
        const me = p.kind === "user" ? userById(this.ctx, p.userId) : null;
        return {
            user: me ? { id: me.id, name: me.name, role: me.role } : null,
            csrf: this.csrf(v),
            path: "/",
            timeZone: timeZone(this.ctx),
            now: this.ctx.now(),
        };
    }

    /** A form post from a page: one API operation, with the browser's session and CSRF token. */
    private async formPost(v: Visit): Promise<Response> {
        const form = await this.form(v);
        const c = this.chromeFor(v);
        if (form === null || !this.sameOrigin(v) || !this.csrfValid(v, form.get("_csrf")))
            return page(
                403,
                pages.messagePage(c, "Form expired", "Reload the page and try again."),
            );
        const principal = this.principal(v);
        if (principal.kind !== "user") return redirect("/login");
        const back = localPath(form.get("_back"));
        const name = form.get("_op") ?? "";
        const op = BY_NAME.get(name);
        if (op === undefined || !isChange(op) || op.access === "operator")
            return page(400, pages.messagePage(c, "That didn't work", "Unknown action.", back));
        const raw: Record<string, unknown> = {};
        for (const param of [...op.params, { name: "dryRun" }]) {
            const values = form.getAll(param.name);
            if (values.length > 0) raw[param.name] = values[values.length - 1];
        }
        const r = await this.api.call(principal, v.ip, name, raw, true);
        if (r.status >= 400) {
            const error = (r.data as { error: string }).error;
            return page(
                r.status,
                pages.messagePage(
                    c,
                    r.status === 429 ? "Slow down" : "That didn't work",
                    error,
                    back,
                ),
            );
        }
        if (name === "createApiToken")
            return page(200, pages.tokenPage(c, (r.data as { token: string }).token));
        if (name === "createIssue")
            return page(200, pages.issuePage(c, r.data as pages.IssueAnswer, back));
        if (name === "addChannel") {
            const warnings = (r.data as { warnings?: string[] }).warnings ?? [];
            if (warnings.length > 0)
                return page(200, pages.messagePage(c, "Channel added", warnings.join(" "), back));
        }
        return redirect(back);
    }

    // --- sign-in ----------------------------------------------------------------------------

    private slackSignIn(): boolean {
        return (
            this.secure &&
            this.ctx.secrets.slackClientId !== null &&
            this.ctx.secrets.slackClientSecret !== null
        );
    }

    private startSession(v: Visit, userId: number): void {
        this.ctx.auth.endSession(this.sessionToken(v));
        const token = this.ctx.auth.createSession(userId);
        v.setCookies.push(this.cookie("ob_session", token, 14 * 86_400));
        // The form token is bound to the session, so it changes too.
        v.csrfSeed = newSecret(24);
        v.setCookies.push(this.cookie("ob_csrf", v.csrfSeed, 400 * 86_400));
    }

    private async logout(v: Visit): Promise<Response> {
        const form = await this.form(v);
        if (form !== null && this.sameOrigin(v) && this.csrfValid(v, form.get("_csrf"))) {
            this.ctx.auth.endSession(this.sessionToken(v));
            v.setCookies.push(this.cookie("ob_session", "", 0));
        }
        return redirect("/login");
    }

    private startSlack(v: Visit): Response {
        const c = this.chromeFor(v);
        if (!this.slackSignIn())
            return page(
                404,
                pages.messagePage(
                    c,
                    "Not available",
                    "Sign in with Slack is not set up on this server.",
                ),
            );
        const tooMany = this.limited(v);
        if (tooMany) return tooMany;
        const state = newSecret(18);
        const nonce = newSecret(18);
        const next = localPath(v.url.searchParams.get("next"));
        const expires = this.ctx.now() + OIDC_MS;
        const value = `${state}.${nonce}.${expires}.${Buffer.from(next).toString("base64url")}`;
        v.setCookies.push(
            this.cookie("ob_oidc", `${value}.${this.ctx.auth.sign("oidc", value)}`, OIDC_MS / 1000),
        );
        return redirect(
            authorizeUrl({
                clientId: this.ctx.secrets.slackClientId as string,
                redirectUri: `${this.origin}/auth/slack/callback`,
                state,
                nonce,
                team: this.ctx.db.meta("team_id"),
            }),
        );
    }

    private async finishSlack(v: Visit): Promise<Response> {
        const c = this.chromeFor(v);
        const failed = (status: number, why: string) =>
            page(status, pages.messagePage(c, "Sign-in failed", why, "/login"));
        if (!this.slackSignIn())
            return failed(404, "Sign in with Slack is not set up on this server.");
        const tooMany = this.limited(v);
        if (tooMany) return tooMany;
        const cookie = v.cookies.get(this.cookieName("ob_oidc")) ?? "";
        v.setCookies.push(this.cookie("ob_oidc", "", 0));
        const parts = cookie.split(".");
        const [state, nonce, expires, next64, mac] = parts;
        const value = parts.slice(0, 4).join(".");
        if (
            parts.length !== 5 ||
            !this.ctx.auth.checkSigned("oidc", value, mac) ||
            Number(expires) < this.ctx.now() ||
            v.url.searchParams.get("state") !== state
        )
            return failed(
                400,
                "This sign-in was started in another browser or took too long. Try again.",
            );
        const code = v.url.searchParams.get("code");
        if (!code || code.length > 500) return failed(400, "Slack did not send a sign-in code.");
        let identity: Awaited<ReturnType<typeof finishSignIn>>;
        try {
            identity = await finishSignIn(this.ctx.fetch, {
                clientId: this.ctx.secrets.slackClientId as string,
                clientSecret: this.ctx.secrets.slackClientSecret as string,
                code,
                redirectUri: `${this.origin}/auth/slack/callback`,
                nonce: nonce as string,
                now: this.ctx.now(),
            });
        } catch (err) {
            if (err instanceof OidcError) return failed(400, err.message);
            throw err;
        }
        // Only members of your own organisation, and only people an admin let in.
        if (!internalTeams(this.ctx).has(identity.teamId))
            return failed(403, "That Slack account belongs to another organisation.");
        const user = userBySlackId(this.ctx, identity.userId);
        if (user === null || user.active !== 1)
            return failed(
                403,
                `You are signed in to Slack, but you can't use owlbox yet. Ask an owlbox admin to add you: your member ID is ${identity.userId}.`,
            );
        this.startSession(v, user.id);
        audit(this.ctx, { id: `user:${user.id}`, name: user.name }, "user.signed_in", null, {
            via: "slack",
        });
        return redirect(localPath(Buffer.from(next64 as string, "base64url").toString("utf8")));
    }

    /**
     * One-time sign-in links: opening the link only shows a button, so link scanners can't use
     * them up; pressing it (a POST with this browser's CSRF token) signs in.
     */
    private async loginLink(v: Visit, method: string): Promise<Response> {
        const c = this.chromeFor(v);
        if (method === "GET") {
            const token = v.url.searchParams.get("token") ?? "";
            const valid = token !== "" && this.ctx.auth.peekLoginLink(token);
            return page(valid ? 200 : 400, pages.linkPage(c, token, valid));
        }
        if (method !== "POST") return new Response("Method not allowed", { status: 405 });
        const tooMany = this.limited(v);
        if (tooMany) return tooMany;
        const form = await this.form(v);
        if (form === null || !this.sameOrigin(v) || !this.csrfValid(v, form.get("_csrf")))
            return page(403, pages.messagePage(c, "Form expired", "Open the link again."));
        const userId = this.ctx.auth.consumeLoginLink(form.get("token") ?? "");
        if (userId === null) return page(400, pages.linkPage(c, "", false));
        this.startSession(v, userId);
        const user = userById(this.ctx, userId);
        audit(this.ctx, { id: `user:${userId}`, name: user?.name ?? "" }, "user.signed_in", null, {
            via: "link",
        });
        return redirect("/");
    }
}
