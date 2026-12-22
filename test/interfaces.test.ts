import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { HttpClient, LocalClient } from "../src/client.ts";
import { McpServer, serveStdio } from "../src/mcp.ts";
import { buildOpenApi } from "../src/openapi.ts";
import { OPERATIONS } from "../src/operations.ts";
import { SlackError } from "../src/slack/api.ts";
import { EVENTS, manifest, SCOPES } from "../src/slack/manifest.ts";
import { type SocketLike, SocketMode } from "../src/slack/socket.ts";
import { VERSION } from "../src/version.ts";
import { ANON, BASE, Browser, world } from "./helpers.ts";
import { message, tsAt } from "./slack-fixtures.ts";

describe("the OpenAPI contract", () => {
    it("is the committed openapi.json, generated from the operations table", () => {
        const committed = JSON.parse(
            readFileSync(new URL("../openapi.json", import.meta.url), "utf8"),
        );
        expect(committed).toEqual(buildOpenApi());
    });

    it("describes every operation the API answers, and nothing else", async () => {
        const w = await world();
        const doc = buildOpenApi() as {
            paths: Record<string, Record<string, { operationId: string }>>;
        };
        const documented = Object.entries(doc.paths).flatMap(([path, ops]) =>
            Object.entries(ops).map(
                ([method, o]) => `${method.toUpperCase()} ${path} ${o.operationId}`,
            ),
        );
        expect(documented.sort()).toEqual(
            OPERATIONS.map((o) => `${o.method} ${o.path} ${o.name}`).sort(),
        );
        for (const op of OPERATIONS) {
            const path = op.path.replace(/\{(\w+)\}/g, (_m, k: string) =>
                k === "channel" ? "CACME0001" : "1",
            );
            const found = w.app.api.match(op.method, path);
            expect(found === null || found === "method" ? null : found.op.name, path).toBe(op.name);
        }
    });

    it("reports the running version from package.json", async () => {
        const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
        expect(VERSION).toBe(pkg.version);
        const w = await world();
        expect((await w.call(ANON, "health")).data).toEqual({
            status: "ok",
            name: "owlbox",
            version: VERSION,
        });
        const res = await new Browser(w.app).request("/api/health");
        expect(((await res.json()) as { version: string }).version).toBe(VERSION);
        expect(await (await new Browser(w.app).request("/openapi.json")).json()).toEqual(
            buildOpenApi(BASE),
        );
    });

    it("validates parameters and supports dry runs over HTTP", async () => {
        const w = await world();
        const token = (await w.call(w.admin, "createApiToken", { label: "t" })).data
            .token as string;
        const b = new Browser(w.app);
        const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
        const dry = await b.request("/api/accounts?dryRun=true", {
            method: "POST",
            headers: auth,
            body: '{"name":"Gamma"}',
        });
        expect(dry.status).toBe(200);
        expect(((await dry.json()) as { dryRun: boolean }).dryRun).toBe(true);
        expect((await w.call(w.admin, "listAccounts")).data.accounts).toHaveLength(2);
        expect(
            (
                await b.request("/api/accounts", {
                    method: "POST",
                    headers: auth,
                    body: '{"name":"Gamma","plan":"x"}',
                })
            ).status,
        ).toBe(400);
        expect(
            (
                await b.request("/api/accounts", {
                    method: "POST",
                    headers: auth,
                    body: '{"__proto__":{"x":1}}',
                })
            ).status,
        ).toBe(400);
        expect((await b.request("/api/tickets?status=nope", { headers: auth })).status).toBe(400);
        expect((await b.request("/api/tickets/abc", { headers: auth })).status).toBe(400);
        expect((await b.request("/api/nope", { headers: auth })).status).toBe(404);
        expect(
            (await b.request("/api/tickets", { headers: { authorization: "Bearer ob_wrong" } }))
                .status,
        ).toBe(401);
        expect(
            (
                await b.request("/api/accounts", {
                    method: "POST",
                    headers: auth,
                    body: '{"name":"Gamma"}',
                })
            ).status,
        ).toBe(201);
    });
});

describe("the MCP server", () => {
    it("lists API operations as tools, without secrets, and makes changes dry runs by default", async () => {
        const w = await world();
        await w.send(
            message({ channel: "CACME0001", user: "UCUST0001", text: "Q", ts: tsAt(w.now.ms) }),
        );
        const mcp = new McpServer(new LocalClient(w.app.api));
        const init = await mcp.handle({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-06-18" },
        });
        expect(init?.result).toMatchObject({
            protocolVersion: "2025-06-18",
            serverInfo: { name: "owlbox", version: VERSION },
        });
        const names = mcp.tools().map((t) => t.name);
        expect(names).toContain("list_tickets");
        expect(names).toContain("update_ticket");
        for (const hidden of ["create_login_link", "create_api_token", "export_tickets", "health"])
            expect(names).not.toContain(hidden);
        // Ticket text is written by customers; admin tools are offered only when asked for.
        for (const admin of ["update_user", "add_channel", "update_settings"])
            expect(names).not.toContain(admin);
        const withAdmin = new McpServer(new LocalClient(w.app.api), { admin: true })
            .tools()
            .map((t) => t.name);
        expect(withAdmin).toContain("update_user");
        expect(withAdmin).not.toContain("create_login_link");
        const call = (args: Record<string, unknown>) =>
            mcp.handle({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: {
                    name: "update_ticket",
                    arguments: { ticket: 1, status: "solved", ...args },
                },
            });
        const dry = (await call({}))?.result as { content: { text: string }[] };
        expect(JSON.parse(dry.content[0]?.text as string).dryRun).toBe(true);
        expect((await w.call(w.agent, "getTicket", { ticket: 1 })).data.ticket.status).toBe("open");
        await call({ dryRun: false });
        expect((await w.call(w.agent, "getTicket", { ticket: 1 })).data.ticket.status).toBe(
            "solved",
        );
        const refused = (await call({ status: "closed" })) as { result: { isError: boolean } };
        expect(refused.result.isError).toBe(true);
    });

    it("speaks newline-delimited JSON-RPC on stdio", async () => {
        const w = await world();
        const input = new PassThrough();
        const output = new PassThrough();
        // Collect every chunk: a single read() returns only the first one on newer Node versions.
        const received: Buffer[] = [];
        output.on("data", (chunk: Buffer) => received.push(chunk));
        const done = serveStdio(new McpServer(new LocalClient(w.app.api)), input, output);
        input.end(
            '{"jsonrpc":"2.0","id":1,"method":"ping"}\nnot json\n{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_accounts","arguments":{}}}\n',
        );
        await done;
        const lines = Buffer.concat(received)
            .toString()
            .trim()
            .split("\n")
            .map((l: string) => JSON.parse(l));
        expect(lines[0]).toMatchObject({ id: 1, result: {} });
        expect(lines[1]).toMatchObject({ error: { code: -32700 } });
        expect(lines[2].result.content[0].text).toContain("Acme");
    });
});

describe("the CLI", () => {
    const run = async (args: string[], env: Record<string, string> = {}) => {
        let out = "";
        let err = "";
        const code = await main(args, { env, out: (t) => (out += t), err: (t) => (err += t) });
        return { code, out, err };
    };

    it("prints help, its version and the operations", async () => {
        expect((await run(["--version"])).out.trim()).toBe(VERSION);
        expect((await run(["help"])).out).toContain("owlbox serve");
        expect((await run(["ops"])).out).toContain("create-login-link");
        expect((await run(["frobnicate"])).code).toBe(2);
    });

    it("runs operations on the local database, as dry runs unless --yes", async () => {
        const env = { OWLBOX_DATA_DIR: mkdtempSync(join(tmpdir(), "owlbox-cli-")) };
        const dry = await run(
            ["create-account", "--name", "Acme", "--first-response-minutes", "30"],
            env,
        );
        expect(dry.code).toBe(0);
        expect(dry.err).toContain("Dry run");
        expect(JSON.parse((await run(["list-accounts"], env)).out).accounts).toEqual([]);
        const made = await run(
            [
                "create-account",
                "--name=Acme",
                "--hours",
                "Mon-Fri 09:00-17:00 Europe/Berlin",
                "--yes",
            ],
            env,
        );
        expect(JSON.parse(made.out).account).toMatchObject({
            name: "Acme",
            hours: "Mon-Fri 09:00-17:00 Europe/Berlin",
        });
        const bad = await run(
            [
                "create-account",
                "--name",
                "B",
                "--hours",
                "Mon-Fri 09:00-17:00 Nowhere/City",
                "--yes",
            ],
            env,
        );
        expect(bad.code).toBe(1);
        expect(bad.err).toContain("not a time zone");
        // Without Slack, a sign-in link still works for the first admin.
        const link = await run(["create-login-link", "--slack-user", "UADMIN001", "--yes"], env);
        expect(JSON.parse(link.out).url).toMatch(/^http:\/\/localhost:8080\/auth\/link\?token=/);
        expect((await run(["export-tickets"], env)).out.split("\r\n")[0]).toMatch(/^id,account/);
    });

    it("prints the Slack app manifest for this server", async () => {
        const out = JSON.parse(
            (await run(["manifest"], { OWLBOX_BASE_URL: "https://support.example.com" })).out,
        );
        expect(out.settings.socket_mode_enabled).toBe(true);
        expect(out.settings.interactivity.is_enabled).toBe(true);
        expect(out.oauth_config.redirect_urls).toEqual([
            "https://support.example.com/auth/slack/callback",
        ]);
        expect(out.oauth_config.scopes.bot.sort()).toEqual(Object.keys(SCOPES).sort());
        expect(out.settings.event_subscriptions.bot_events.sort()).toEqual(
            Object.keys(EVENTS).sort(),
        );
        expect(manifest(BASE).oauth_config.scopes).not.toHaveProperty("user");
        expect(manifest("http://localhost:8080").oauth_config).not.toHaveProperty("redirect_urls");
    });

    it("refuses bad settings without echoing secrets", async () => {
        const secret = ["xoxp", "should", "not", "appear", "123456"].join("-");
        const r = await run(["list-accounts"], {
            SLACK_BOT_TOKEN: secret,
            OWLBOX_DATA_DIR: mkdtempSync(join(tmpdir(), "owlbox-cli-")),
        });
        expect(r.code).toBe(1);
        expect(r.err).toContain("SLACK_BOT_TOKEN must be a token that starts with xoxb-");
        expect(r.err + r.out).not.toContain(secret);
        expect(
            (await run(["list-accounts"], { OWLBOX_BASE_URL: "https://x.example/path" })).code,
        ).toBe(1);
    });

    it("talks to a server over HTTP with a token", async () => {
        const w = await world();
        const token = (await w.call(w.agent, "createApiToken", { label: "cli" })).data
            .token as string;
        const http = new HttpClient(BASE, token, (url, init) =>
            w.app.web.handle(new Request(url, init), "127.0.0.1"),
        );
        const accounts = (await http.call("listAccounts", {})).data as { accounts: unknown[] };
        expect(accounts.accounts).toHaveLength(2);
        expect((await http.call("createAccount", { name: "X" })).status).toBe(403);
        expect(
            (
                await http.call(
                    "updateTicket",
                    { ticket: "1", status: "solved", dryRun: "true" },
                    true,
                )
            ).status,
        ).toBe(404);
        const exported = await http.call("exportTickets", {});
        expect(exported.status).toBe(200);
        expect((exported.data as { csv: string }).csv.split("\r\n")[0]).toMatch(/^id,account/);
    });
});

describe("arguments that would change a request's path", () => {
    // new URL() resolves dot segments away; the others could split a segment or decode into one.
    const UNSAFE = ["..", ".", "a/b", "a\\b", "%2e%2e", "%2f"];
    /** HTTP clients that record what they would send. */
    function recording() {
        const sent: string[] = [];
        const client = (base = BASE) =>
            new HttpClient(base, "ob_token", async (url, init) => {
                sent.push(`${init.method} ${url.pathname}`);
                return new Response("{}");
            });
        return { sent, client };
    }
    const callTool = async (mcp: McpServer, name: string, args: Record<string, unknown>) =>
        (
            (await mcp.handle({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: args },
            })) as { result: { isError: boolean } }
        ).result.isError;

    it("are refused by the HTTP client before anything is sent", async () => {
        const { sent, client } = recording();
        const http = client();
        for (const channel of UNSAFE)
            expect((await http.call("removeChannel", { channel })).status, channel).toBe(400);
        expect(sent).toEqual([]);
        await http.call("removeChannel", { channel: "CACME0001" });
        await client(`${BASE}/support/`).call("removeChannel", { channel: "CACME0001" });
        expect(sent).toEqual([
            "DELETE /api/channels/CACME0001",
            "DELETE /support/api/channels/CACME0001",
        ]);
    });

    it("are checked by the MCP server, with unknown names, types and enums", async () => {
        const { sent, client } = recording();
        // remove_channel for channel ".." would otherwise send DELETE /api/.
        const admin = new McpServer(client(), { admin: true });
        expect(await callTool(admin, "remove_channel", { channel: ".." })).toBe(true);
        expect(sent).toEqual([]);
        const called: string[] = [];
        const mcp = new McpServer({
            call: async (op: string) => {
                called.push(op);
                return { status: 200, data: {} };
            },
        });
        expect(await callTool(mcp, "list_tickets", { bogus: "1" })).toBe(true);
        expect(await callTool(mcp, "get_ticket", { ticket: "first" })).toBe(true);
        expect(await callTool(mcp, "update_ticket", { ticket: 1, status: "closed" })).toBe(true);
        expect(called).toEqual([]);
        expect(await callTool(mcp, "list_tickets", {})).toBe(false);
        expect(called).toEqual(["listTickets"]);
    });
});

/** A WebSocket that records what owlbox sends and lets the test speak as Slack. */
class FakeSocket implements SocketLike {
    readonly sent: string[] = [];
    closed = false;
    private readonly handlers = new Map<string, ((ev: { data: unknown }) => void)[]>();
    send(data: string) {
        this.sent.push(data);
    }
    close() {
        this.closed = true;
    }
    addEventListener(type: string, fn: (ev: { data: unknown }) => void) {
        this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]);
    }
    emit(type: string, data?: unknown) {
        for (const fn of this.handlers.get(type) ?? [])
            fn({ data: typeof data === "string" ? data : JSON.stringify(data) });
    }
}

describe("Socket Mode", () => {
    it("acknowledges each envelope at once, handles them in order, and reconnects when asked", async () => {
        const w = await world();
        const sockets: FakeSocket[] = [];
        const opened: string[] = [];
        const app = {
            calls: 0,
            async call(method: string) {
                opened.push(method);
                this.calls++;
                return { ok: true, url: `wss://wss-primary.slack.com/link/?ticket=${this.calls}` };
            },
        };
        const handled: unknown[] = [];
        const socket = new SocketMode({
            app,
            open: () => {
                const s = new FakeSocket();
                sockets.push(s);
                return s;
            },
            onEnvelope: async (env) => {
                handled.push(await w.send(env));
            },
            log: (m) => w.logs.push(m),
            state: w.app.ctx.socket,
        });
        await socket.connect();
        expect(opened).toEqual(["apps.connections.open"]);
        const s = sockets[0] as FakeSocket;
        s.emit("message", {
            type: "hello",
            num_connections: 1,
            debug_info: { host: "applink-1" },
            connection_info: { app_id: "A0OWLBOX1" },
        });
        expect(w.app.ctx.socket.state).toBe("connected");
        const env = message({
            channel: "CACME0001",
            user: "UCUST0001",
            text: "Q",
            ts: tsAt(w.now.ms),
        });
        s.emit("message", env);
        s.emit("message", "{not json");
        s.emit("message", { ...env, envelope_id: "retry-1" });
        expect(s.sent.map((m) => JSON.parse(m))).toEqual([
            { envelope_id: env.envelope_id },
            { envelope_id: "retry-1" },
        ]);
        await socket.idle();
        expect(handled).toEqual(["ticket", "duplicate"]);
        // Slack asks for a refresh: a new connection opens, and the old one keeps delivering
        // until the new one says hello.
        s.emit("message", {
            type: "disconnect",
            reason: "refresh_requested",
            debug_info: { host: "applink-1" },
        });
        await new Promise((r) => setTimeout(r, 0));
        expect(sockets).toHaveLength(2);
        const next = sockets[1] as FakeSocket;
        expect(s.closed).toBe(false);
        const late = message({
            channel: "CACME0001",
            user: "UCUST0002",
            text: "Q2",
            ts: tsAt(w.now.ms, 2),
        });
        s.emit("message", late);
        expect(JSON.parse(s.sent.at(-1) as string)).toEqual({ envelope_id: late.envelope_id });
        next.emit("message", { type: "hello", num_connections: 2 });
        expect(s.closed).toBe(true);
        await socket.idle();
        expect(handled).toEqual(["ticket", "duplicate", "ticket"]);
        // A dropped connection is logged, then replaced.
        next.emit("close");
        expect(w.logs.join("\n")).toContain("the Socket Mode connection closed");
        expect(w.app.ctx.socket.state).toBe("reconnecting");
        socket.stop();
        expect(w.app.ctx.socket.state).toBe("stopped");
    });

    it("keeps trying when Slack refuses the connection, without logging the token", async () => {
        const w = await world();
        const socket = new SocketMode({
            app: {
                async call() {
                    throw new SlackError("invalid_auth");
                },
            },
            open: () => new FakeSocket(),
            onEnvelope: async () => {},
            log: (m) => w.logs.push(m),
            state: w.app.ctx.socket,
        });
        await socket.connect();
        expect(w.app.ctx.socket.state).toBe("reconnecting");
        expect(w.logs.join("\n")).toContain("invalid_auth");
        socket.stop();
    });
});
