import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/core/context.ts";
import { ANON, BASE, Browser, OPERATOR, signIn, world } from "./helpers.ts";
import { MEMBERS, message, tsAt } from "./slack-fixtures.ts";

const ACME = "CACME0001";
const XSS = `<script>alert(1)</script><img src=x onerror=alert(1)>"'`;

describe("the inbox", () => {
    it("sends anonymous visitors to sign in, and answers the API with 401", async () => {
        const w = await world();
        const b = new Browser(w.app);
        for (const path of ["/", "/tickets/1", "/settings", "/audit", "/me", "/tickets.csv"]) {
            const r = await b.get(path);
            expect(r.status, path).toBe(303);
            expect(r.headers.get("location"), path).toBe(`/login?next=${encodeURIComponent(path)}`);
        }
        expect((await b.request("/api/tickets")).status).toBe(401);
        expect((await b.request("/api/health")).status).toBe(200);
        const login = await b.get("/login");
        expect(login.headers.get("content-security-policy")).toContain("default-src 'none'");
        expect(login.headers.get("x-frame-options")).toBe("DENY");
        expect(login.headers.get("strict-transport-security")).toContain("max-age");
        expect(b.lastHtml).toContain("Sign in with Slack is not set up");
    });

    it("lets agents work tickets and keeps admin pages and operations for admins", async () => {
        const w = await world();
        await w.send(message({ channel: ACME, user: "UCUST0001", text: "Q", ts: tsAt(w.now.ms) }));
        const b = new Browser(w.app);
        await signIn(b, w, "UAGENT001");
        expect((await b.get("/")).status).toBe(200);
        expect(b.lastHtml).toContain('href="/tickets/1"');
        expect(b.lastHtml).not.toContain('href="/settings"');
        expect((await b.get("/tickets/1")).status).toBe(200);
        expect(
            (await b.act("updateTicket", { ticket: "1", assignee: "me" }, "/tickets/1")).status,
        ).toBe(303);
        expect(
            (await b.act("updateTicket", { ticket: "1", status: "solved" }, "/tickets/1")).status,
        ).toBe(303);
        expect((await w.call(w.agent, "getTicket", { ticket: 1 })).data.ticket).toMatchObject({
            status: "solved",
            assignee: { name: "Abe Agent" },
        });
        expect((await b.get("/settings")).status).toBe(403);
        expect((await b.get("/audit")).status).toBe(403);
        for (const [op, fields] of [
            ["updateSettings", { alertChannel: "" }],
            ["createAccount", { name: "Evil" }],
            ["addUser", { slackUser: "UCUST0001", role: "admin" }],
            ["updateUser", { user: String(w.agent.userId), role: "admin" }],
            ["addChannel", { channel: "CBETA0001", account: "1" }],
        ] as const)
            expect((await b.act(op, fields, "/")).status, op).toBe(403);
        // The operator-only sign-in link can't be made from a page.
        expect((await b.act("createLoginLink", { slackUser: "UAGENT001" }, "/")).status).toBe(400);
        // Agents' API tokens can do what agents can, and no more.
        expect((await w.call(w.agent, "listAudit")).status).toBe(403);
        expect((await w.call(w.agent, "createLoginLink", { slackUser: "UAGENT001" })).status).toBe(
            403,
        );
        expect((await w.call(ANON, "listTickets")).status).toBe(401);
    });

    it("lets admins give an account holidays in Settings", async () => {
        const w = await world();
        const b = new Browser(w.app);
        await signIn(b, w, "UADMIN001");
        const r = await b.act(
            "updateAccount",
            {
                account: String(w.acme),
                hours: "Mon-Fri 09:00-17:00 Europe/Berlin",
                holidays: "2026-12-25",
            },
            "/settings",
        );
        expect(r.status).toBe(303);
        await b.get("/settings");
        expect(b.lastHtml).toContain("Mon-Fri 09:00-17:00 Europe/Berlin, 1 holiday</td>");
        expect(b.lastHtml).toContain('name="holidays" value="2026-12-25"');
    });

    it("signs people out everywhere when they are deactivated, and keeps one admin", async () => {
        const w = await world();
        const b = new Browser(w.app);
        await signIn(b, w, "UAGENT001");
        const token = (await w.call(w.agent, "createApiToken", { label: "cli" })).data
            .token as string;
        expect(
            (await w.call(w.admin, "updateUser", { user: w.agent.userId, active: false })).status,
        ).toBe(200);
        expect((await b.get("/")).status).toBe(303);
        expect(
            (await b.request("/api/tickets", { headers: { authorization: `Bearer ${token}` } }))
                .status,
        ).toBe(401);
        expect(
            (await w.call(w.admin, "updateUser", { user: w.admin.userId, role: "agent" })).status,
        ).toBe(409);
        expect(
            (await w.call(w.admin, "updateUser", { user: w.admin.userId, active: false })).status,
        ).toBe(409);
        expect((await w.call(OPERATOR, "createLoginLink", { slackUser: "UAGENT001" })).status).toBe(
            409,
        );
        // Reactivating someone does not bring their old tokens back.
        await w.call(w.admin, "updateUser", { user: w.agent.userId, active: true });
        const again = await b.request("/api/tickets", {
            headers: { authorization: `Bearer ${token}` },
        });
        expect(again.status).toBe(401);
    });

    it("refuses forms and API changes without this browser's CSRF token, and other sites", async () => {
        const w = await world();
        await w.send(message({ channel: ACME, user: "UCUST0001", text: "Q", ts: tsAt(w.now.ms) }));
        const b = new Browser(w.app);
        await signIn(b, w, "UAGENT001");
        await b.get("/tickets/1");
        const csrf = b.csrf();
        expect(
            (
                await b.post("/do", {
                    _op: "updateTicket",
                    _csrf: "forged",
                    ticket: "1",
                    status: "solved",
                })
            ).status,
        ).toBe(403);
        expect(
            (
                await b.post(
                    "/do",
                    { _op: "updateTicket", _csrf: csrf, ticket: "1", status: "solved" },
                    { origin: "https://evil.example" },
                )
            ).status,
        ).toBe(403);
        const api = (headers: Record<string, string>) =>
            b.request("/api/tickets/1", {
                method: "PATCH",
                headers: { "content-type": "application/json", ...headers },
                body: '{"status":"solved"}',
            });
        expect((await api({})).status).toBe(403);
        expect((await api({ "x-csrf-token": csrf, origin: "https://evil.example" })).status).toBe(
            403,
        );
        expect(
            (
                await b.request("/api/tickets/1", {
                    method: "PATCH",
                    headers: { "x-csrf-token": csrf, "content-type": "text/plain" },
                    body: '{"status":"solved"}',
                })
            ).status,
        ).toBe(415);
        expect((await w.call(w.agent, "getTicket", { ticket: 1 })).data.ticket.status).toBe("open");
        expect((await api({ "x-csrf-token": csrf })).status).toBe(200);
        // A token from a signed-out session no longer works after signing in again.
        const other = new Browser(w.app, "198.51.100.8");
        await signIn(other, w, "UADMIN001");
        expect(
            (
                await other.post("/do", {
                    _op: "updateTicket",
                    _csrf: csrf,
                    ticket: "1",
                    status: "open",
                })
            ).status,
        ).toBe(403);
    });

    it("uses each one-time sign-in link once, before it expires", async () => {
        const w = await world();
        const link = new URL(
            (await w.call(OPERATOR, "createLoginLink", { slackUser: "UAGENT001" })).data.url,
        );
        const token = link.searchParams.get("token") as string;
        const b = new Browser(w.app);
        // Opening the link (as a link scanner would) signs nobody in.
        expect((await b.get(link.pathname + link.search)).status).toBe(200);
        expect(b.lastHtml).toContain('action="/auth/link"');
        expect((await b.get("/")).status).toBe(303);
        expect((await b.post("/auth/link", { _csrf: b.csrf(), token })).status).toBe(303);
        expect((await b.get("/")).status).toBe(200);
        // Used: the link page says so, and replaying the form fails.
        expect(
            (await new Browser(w.app, "198.51.100.9").get(link.pathname + link.search)).status,
        ).toBe(400);
        await b.get("/");
        expect((await b.post("/auth/link", { _csrf: b.csrf(), token })).status).toBe(400);
        // A link opened in time but used after it expired fails too.
        const slow = new URL(
            (await w.call(OPERATOR, "createLoginLink", { slackUser: "UAGENT001" })).data.url,
        );
        const d = new Browser(w.app, "198.51.100.11");
        expect((await d.get(slow.pathname + slow.search)).status).toBe(200);
        w.now.ms += 16 * 60_000;
        expect(
            (
                await d.post("/auth/link", {
                    _csrf: d.csrf(),
                    token: slow.searchParams.get("token") as string,
                })
            ).status,
        ).toBe(400);
        expect((await d.get("/")).status).toBe(303);
        const late = new URL(
            (await w.call(OPERATOR, "createLoginLink", { slackUser: "UAGENT001" })).data.url,
        );
        w.now.ms += 16 * 60_000;
        const c = new Browser(w.app, "198.51.100.10");
        expect((await c.get(late.pathname + late.search)).status).toBe(400);
        // Before the server ever ran, owlbox asks Slack which workspace it is in.
        w.app.db.setMeta("team_id", null);
        expect((await w.call(OPERATOR, "createLoginLink", { slackUser: "USTAFF001" })).status).toBe(
            201,
        );
        expect(w.app.db.meta("team_id")).toBe("THOME0001");
        // New people from a link must be members of your organisation.
        expect((await w.call(OPERATOR, "createLoginLink", { slackUser: "UCUST0001" })).status).toBe(
            400,
        );
        expect((await w.call(OPERATOR, "createLoginLink", { slackUser: "UGUEST001" })).status).toBe(
            400,
        );
    });

    it("escapes Slack text and names everywhere, and keeps only safe links", async () => {
        const w = await world();
        MEMBERS.UCUSTEVIL = ["TACME0001", `Eve ${XSS}`];
        try {
            const text = `${XSS.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")} <javascript:alert(1)|click me> <https://ok.example/a?b=1&amp;c="x"|fine> <https://x.example|"><img src=x onerror=alert(2)>> *bold* \`code\``;
            await w.send(message({ channel: ACME, user: "UCUSTEVIL", text, ts: tsAt(w.now.ms) }));
            await w.call(OPERATOR, "createAccount", { name: `Acme ${XSS}` });
            const b = new Browser(w.app);
            await signIn(b, w, "UADMIN001");
            for (const path of ["/", "/tickets/1", "/settings", "/audit"]) {
                await b.get(path);
                // Escaped text may say "onerror"; no real tag or attribute may. Quotes inside
                // values are escaped, so dropping quoted values leaves only real attributes.
                const markup = b.lastHtml.replace(/"[^"]*"/g, '""');
                expect(markup, path).not.toMatch(/<(script|img)\b|<[^>]*\son\w+=/i);
                expect(b.lastHtml, path).not.toMatch(/href="\s*javascript/i);
            }
            await b.get("/tickets/1");
            expect(b.lastHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
            expect(b.lastHtml).toContain(
                '<a href="https://ok.example/a?b=1&amp;c=&quot;x&quot;" rel="noopener noreferrer nofollow">fine</a>',
            );
            expect(b.lastHtml).toContain("click me");
            expect(b.lastHtml).toContain("<strong>bold</strong>");
            expect(b.lastHtml).toContain("<code>code</code>");
        } finally {
            delete MEMBERS.UCUSTEVIL;
        }
    });

    it("exports the filtered tickets as CSV that spreadsheets won't run", async () => {
        const w = await world();
        await w.send(
            message({
                channel: ACME,
                user: "UCUST0001",
                text: '=HYPERLINK("https://evil.example","x")',
                ts: tsAt(w.now.ms, 1),
            }),
        );
        await w.send(
            message({
                channel: "CBETA0001",
                user: "UBETA0001",
                text: "Beta, question",
                ts: tsAt(w.now.ms, 2),
            }),
        );
        await w.send(
            message({
                channel: ACME,
                user: "UCUST0002",
                text: "help;=cmd|' /C calc'!A0",
                ts: tsAt(w.now.ms, 3),
            }),
        );
        await w.call(w.agent, "updateTicket", { ticket: 2, assignee: "me" });
        const b = new Browser(w.app);
        await signIn(b, w, "UAGENT001");
        const all = await b.get("/tickets.csv?status=all");
        expect(all.headers.get("content-type")).toContain("text/csv");
        const csv = await all.text();
        expect(csv.split("\r\n")[0]).toBe(
            "id,account,channel,status,assignee,requester,title,created_at,first_response_due,first_response_at,first_response_breached,resolution_breached,solved_at,url",
        );
        expect(csv).toContain(`"'=HYPERLINK(""https://evil.example"",""x"")"`);
        expect(csv).toContain('"Beta, question"');
        // Locales that separate cells with ";" must not see a formula either.
        expect(csv).toContain(`"help;=cmd|' /C calc'!A0"`);
        const mine = await (await b.get("/tickets.csv?assignee=me")).text();
        expect(mine.trim().split("\r\n")).toHaveLength(2);
        expect(mine).toContain("Bea Beta");
        const acme = (await w.call(w.agent, "exportTickets", { account: w.acme })).data
            .csv as string;
        expect(acme).not.toContain("Bea Beta");
        const api = await b.request("/api/tickets/export?assignee=none");
        expect(await api.text()).toContain("HYPERLINK");
    });

    it("filters the inbox by account, status, assignee and lateness", async () => {
        const w = await world();
        await w.send(
            message({ channel: ACME, user: "UCUST0001", text: "Acme one", ts: tsAt(w.now.ms, 1) }),
        );
        await w.send(
            message({
                channel: "CBETA0001",
                user: "UBETA0001",
                text: "Beta one",
                ts: tsAt(w.now.ms, 2),
            }),
        );
        await w.call(w.agent, "updateTicket", { ticket: 2, status: "pending", assignee: "me" });
        const b = new Browser(w.app);
        await signIn(b, w, "UAGENT001");
        const titles = async (q: string) => {
            await b.get(`/${q}`);
            return [...b.lastHtml.matchAll(/class="title" href="\/tickets\/\d+">([^<]+)</g)].map(
                (m) => m[1],
            );
        };
        expect(await titles("")).toEqual(["Beta one", "Acme one"]);
        expect(await titles(`?account=${w.acme}`)).toEqual(["Acme one"]);
        expect(await titles("?status=pending")).toEqual(["Beta one"]);
        expect(await titles("?assignee=me")).toEqual(["Beta one"]);
        expect(await titles("?assignee=none")).toEqual(["Acme one"]);
        expect(await titles("?breached=true")).toEqual([]);
        w.now.ms += 61 * 60_000;
        expect(await titles("?breached=true")).toEqual(["Acme one"]);
        expect(await titles("?q=beta")).toEqual(["Beta one"]);
        expect((await b.get("/?status=bogus")).status).toBe(400);
    });

    it("filters tickets by the day they were created, in the inbox's time zone", async () => {
        const w = await world();
        await w.call(OPERATOR, "updateSettings", { timeZone: "America/New_York" });
        // The clock reads Wednesday 10 June 2026, 08:00 UTC: 04:00 in New York.
        const HOUR = 60 * 60_000;
        for (const [text, at, n] of [
            ["Tuesday night", w.now.ms - 5 * HOUR, 1],
            ["Wednesday", w.now.ms, 2],
            ["Thursday", w.now.ms + 24 * HOUR, 3],
        ] as const)
            await w.send(message({ channel: ACME, user: "UCUST0001", text, ts: tsAt(at, n) }));
        const titles = async (params: Record<string, string>) =>
            (await w.call(w.agent, "listTickets", { status: "all", ...params })).data.tickets.map(
                (t: { title: string }) => t.title,
            );
        expect(await titles({ since: "2026-06-10" })).toEqual(["Thursday", "Wednesday"]);
        expect(await titles({ until: "2026-06-09" })).toEqual(["Tuesday night"]);
        expect(await titles({ since: "2026-06-10", until: "2026-06-10" })).toEqual(["Wednesday"]);
        for (const bad of [{ since: "2026-06-31" }, { until: "10/06/2026" }])
            expect((await w.call(w.agent, "listTickets", bad)).status).toBe(400);
        const backwards = await w.call(w.agent, "listTickets", {
            since: "2026-06-11",
            until: "2026-06-10",
        });
        expect(backwards.data.error).toBe("until must not be before since");
        const csv = (await w.call(w.agent, "exportTickets", { status: "all", since: "2026-06-11" }))
            .data.csv as string;
        expect(csv.trim().split("\r\n")).toHaveLength(2);
        expect(csv).toContain("Thursday");
        const b = new Browser(w.app);
        await signIn(b, w, "UAGENT001");
        await b.get("/?status=all&since=2026-06-10&until=2026-06-10");
        expect(b.lastHtml).toContain('name="since" value="2026-06-10"');
        expect(b.lastHtml).toContain(
            'href="/tickets.csv?status=all&amp;since=2026-06-10&amp;until=2026-06-10"',
        );
        const file = await (await b.get("/tickets.csv?status=all&until=2026-06-09")).text();
        expect(file).toContain("Tuesday night");
        expect(file).not.toContain("Wednesday");
    });
});

describe("Sign in with Slack", () => {
    const secrets = { slackClientId: "123.456", slackClientSecret: "test-client-secret-value" };

    /** Slack's token endpoint, answering with an ID token for the nonce of the last sign-in. */
    function slackOidc(claims: Record<string, unknown>) {
        const requests: string[] = [];
        const signIn = { nonce: "" };
        const fetch: FetchLike = async (url, init) => {
            requests.push(`${url} ${String(init.body)}`);
            const nonce = signIn.nonce;
            const body = Buffer.from(
                JSON.stringify({
                    iss: "https://slack.com",
                    aud: "123.456",
                    exp: 1_900_000_000,
                    nonce,
                    ...claims,
                }),
            ).toString("base64url");
            return new Response(
                JSON.stringify({
                    ok: true,
                    access_token: "unused",
                    token_type: "Bearer",
                    id_token: `e30.${body}.sig`,
                }),
                {
                    headers: { "content-type": "application/json" },
                },
            );
        };
        return { fetch, requests, signIn };
    }

    async function flow(
        claims: Record<string, unknown>,
        tamper: (callback: URL) => void = () => {},
    ) {
        const oidc = slackOidc(claims);
        const w = await world({ secrets, fetch: oidc.fetch });
        const b = new Browser(w.app);
        const start = await b.get("/auth/slack?next=/tickets/1");
        const authorize = new URL(start.headers.get("location") as string);
        oidc.signIn.nonce = authorize.searchParams.get("nonce") as string;
        const callback = new URL(`${BASE}/auth/slack/callback`);
        callback.searchParams.set("code", "code-from-slack");
        callback.searchParams.set("state", authorize.searchParams.get("state") as string);
        tamper(callback);
        const done = await b.get(callback.pathname + callback.search);
        return { w, b, authorize, done, oidc };
    }

    const member = (user: string, team = "THOME0001") => ({
        "https://slack.com/user_id": user,
        "https://slack.com/team_id": team,
    });

    it("signs in people an admin added, from your own workspace", async () => {
        const { b, authorize, done, oidc } = await flow(member("UAGENT001"));
        expect(authorize.origin + authorize.pathname).toBe(
            "https://slack.com/openid/connect/authorize",
        );
        expect(authorize.searchParams.get("scope")).toBe("openid profile email");
        expect(authorize.searchParams.get("redirect_uri")).toBe(`${BASE}/auth/slack/callback`);
        expect(authorize.searchParams.get("team")).toBe("THOME0001");
        expect(done.status).toBe(303);
        expect(done.headers.get("location")).toBe("/tickets/1");
        expect((await b.get("/")).status).toBe(200);
        expect(oidc.requests[0]).toContain("https://slack.com/api/openid.connect.token");
    });

    it("refuses other organisations, people nobody added, and forged or replayed sign-ins", async () => {
        expect((await flow(member("UCUST0001", "TACME0001"))).done.status).toBe(403);
        // An inbox user's member ID with another organisation's team is refused too.
        const elsewhere = await flow(member("UAGENT001", "TACME0001"));
        expect(elsewhere.done.status).toBe(403);
        expect(elsewhere.b.lastHtml).toContain("belongs to another organisation");
        const stranger = await flow(member("USTAFF001"));
        expect(stranger.done.status).toBe(403);
        expect(stranger.b.lastHtml).toContain("USTAFF001");
        expect((await flow({ ...member("UAGENT001"), nonce: "other" })).done.status).toBe(400);
        expect((await flow({ ...member("UAGENT001"), aud: "999.999" })).done.status).toBe(400);
        expect(
            (await flow({ ...member("UAGENT001"), iss: "https://evil.example" })).done.status,
        ).toBe(400);
        expect((await flow({ ...member("UAGENT001"), exp: 1 })).done.status).toBe(400);
        expect(
            (await flow(member("UAGENT001"), (u) => u.searchParams.set("state", "forged"))).done
                .status,
        ).toBe(400);
        // A callback in a browser that never started the sign-in.
        const { w } = await flow(member("UAGENT001"));
        const fresh = new Browser(w.app, "198.51.100.20");
        expect((await fresh.get("/auth/slack/callback?code=x&state=y")).status).toBe(400);
    });

    it("is off without HTTPS or credentials, and is rate limited", async () => {
        const w = await world();
        expect((await new Browser(w.app).get("/auth/slack")).status).toBe(404);
        const on = await world({ secrets, fetch: slackOidc(member("UAGENT001")).fetch });
        const b = new Browser(on.app);
        let last = 0;
        for (let i = 0; i < 31; i++) last = (await b.get("/auth/slack")).status;
        expect(last).toBe(429);
    });
});
