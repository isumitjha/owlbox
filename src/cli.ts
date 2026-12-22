import { mkdirSync, readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { type App, openApp } from "./app.ts";
import { BackupError, backup, inspect, releaseLease, restore, takeLease } from "./backup.ts";
import { type Client, HttpClient, LocalClient } from "./client.ts";
import { type Config, ConfigError, dbPath, loadConfig } from "./config.ts";
import { digestIfDue, sweep } from "./core/alerts.ts";
import { learnWorkspace } from "./core/people.ts";
import { Db } from "./db.ts";
import { McpServer, serveStdio } from "./mcp.ts";
import { listen } from "./node.ts";
import { buildOpenApi } from "./openapi.ts";
import { isChange, OPERATIONS, type Operation } from "./operations.ts";
import { SlackApi } from "./slack/api.ts";
import { handleEnvelope } from "./slack/events.ts";
import { manifest } from "./slack/manifest.ts";
import { deliver } from "./slack/outbox.ts";
import { type SocketLike, SocketMode } from "./slack/socket.ts";
import { redact } from "./text.ts";
import { VERSION } from "./version.ts";

export interface Io {
    env: Record<string, string | undefined>;
    out: (text: string) => void;
    err: (text: string) => void;
    stdin?: Readable;
    stdout?: Writable;
}

const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const COMMANDS = new Map<string, Operation>(OPERATIONS.map((op) => [kebab(op.name), op]));

const HELP = `owlbox ${VERSION}: a support desk for customer channels in Slack, on your own server

Server:
  owlbox serve                     run the inbox and the Slack connection (settings from the environment)
  owlbox manifest                  print the Slack app manifest for this server
  owlbox backup FILE               copy the database to FILE (safe while the server runs)
  owlbox restore FILE [--yes]      replace the database with a backup (server stopped)
  owlbox mcp [--admin]              an MCP server on stdin and stdout (admin tools with --admin)
  owlbox openapi                   print the OpenAPI document

API (every operation of the JSON API; run "owlbox ops" for the list):
  owlbox create-login-link --slack-user U0123ABCD --yes
  owlbox create-account --name "Acme" --first-response-minutes 60 --hours "Mon-Fri 09:00-17:00 Europe/Berlin" --yes
  owlbox add-channel --channel C0123ABCD --account 1 --yes
  owlbox list-tickets --status open --breached true

Flags take an operation's parameter names in kebab case. Changes are dry runs unless --yes is
given. Commands work on the local database (OWLBOX_DATA_DIR) as the operator, or on a server
when OWLBOX_URL and OWLBOX_TOKEN are set.
`;

/** "--name value", "--name=value" and bare "--flag" (true); names become camelCase. */
function parseArgs(args: string[]): { positional: string[]; flags: Map<string, string> } {
    const positional: string[] = [];
    const flags = new Map<string, string>();
    const camel = (s: string) => s.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
    for (let i = 0; i < args.length; i++) {
        const a = args[i] as string;
        if (!a.startsWith("--")) {
            positional.push(a);
            continue;
        }
        const eq = a.indexOf("=");
        if (eq > 0) flags.set(camel(a.slice(2, eq)), a.slice(eq + 1));
        else if (i + 1 < args.length && !(args[i + 1] as string).startsWith("--"))
            flags.set(camel(a.slice(2)), args[++i] as string);
        else flags.set(camel(a.slice(2)), "true");
    }
    return { positional, flags };
}

function slackFor(config: Config): SlackApi | null {
    return config.secrets.slackBot ? new SlackApi(config.secrets.slackBot) : null;
}

function localApp(env: Io["env"], log?: (m: string) => void): { app: App; config: Config } {
    const config = loadConfig(env);
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    const app = openApp({
        dbPath: config.dbPath,
        baseUrl: config.baseUrl,
        slack: slackFor(config),
        secrets: config.secrets,
        extraTeams: config.internalTeams,
        ...(log ? { log } : {}),
    });
    return { app, config };
}

function client(io: Io): { client: Client; close: () => void } {
    const url = io.env.OWLBOX_URL;
    if (url) {
        const file = io.env.OWLBOX_TOKEN_FILE;
        const token = (file ? readFileSync(file, "utf8") : (io.env.OWLBOX_TOKEN ?? "")).trim();
        if (!token)
            throw new ConfigError(
                "OWLBOX_URL is set, so OWLBOX_TOKEN (or OWLBOX_TOKEN_FILE) is needed too",
            );
        return { client: new HttpClient(url, token), close: () => {} };
    }
    const { app } = localApp(io.env, (m) => io.err(`${m}\n`));
    return { client: new LocalClient(app.api), close: () => app.db.close() };
}

async function runOperation(op: Operation, flags: Map<string, string>, io: Io): Promise<number> {
    const yes = flags.get("yes") === "true";
    flags.delete("yes");
    const params: Record<string, unknown> = Object.fromEntries(flags);
    if (isChange(op)) params.dryRun = yes ? "false" : "true";
    const { client: c, close } = client(io);
    try {
        const r = await c.call(op.name, params, true);
        if (r.status >= 400) {
            io.err(
                `error ${r.status}: ${(r.data as { error?: string }).error ?? JSON.stringify(r.data)}\n`,
            );
            return 1;
        }
        const csv = (r.data as { csv?: unknown }).csv;
        io.out(
            op.result === "Csv" && typeof csv === "string"
                ? csv
                : `${JSON.stringify(r.data, null, 2)}\n`,
        );
        if (isChange(op) && !yes)
            io.err("Dry run: nothing was changed. Rerun with --yes to do it.\n");
        return 0;
    } finally {
        close();
    }
}

async function identify(app: App, log: (m: string) => void): Promise<void> {
    if (app.ctx.slack === null) return;
    try {
        const team = await learnWorkspace(app.ctx);
        log(`connected to Slack workspace ${team} as ${app.db.meta("bot_user_id")}`);
    } catch (err) {
        log(
            `Slack refused the bot token (${(err as Error).message}); the inbox runs without Slack`,
        );
    }
}

async function serve(io: Io): Promise<number> {
    const log = (m: string) => io.err(`${new Date().toISOString()} ${redact(m)}\n`);
    const { app, config } = localApp(io.env, log);
    const owner = `${process.pid}-${Math.random().toString(36).slice(2)}`;
    if (!takeLease(app.db, owner, Date.now())) {
        io.err("another owlbox server is using this database\n");
        app.db.close();
        return 1;
    }
    await identify(app, log);
    let socket: SocketMode | null = null;
    if (app.ctx.slack && config.secrets.slackApp) {
        socket = new SocketMode({
            app: new SlackApi(config.secrets.slackApp),
            open: (url) => new WebSocket(url) as unknown as SocketLike,
            onEnvelope: (env) => handleEnvelope(app.ctx, env),
            log,
            state: app.ctx.socket,
        });
        void socket.connect();
    } else {
        log(
            "SLACK_BOT_TOKEN and SLACK_APP_TOKEN are not both set: the inbox runs, but no Slack events arrive",
        );
    }
    let server: Awaited<ReturnType<typeof listen>>;
    try {
        server = await listen((req, ip) => app.web.handle(req, ip), {
            host: config.host,
            port: config.port,
            baseUrl: config.baseUrl,
            trustProxy: config.trustProxy,
            log,
        });
    } catch (err) {
        socket?.stop();
        releaseLease(app.db, owner);
        app.db.close();
        throw err;
    }
    let busy = false;
    const tick = async () => {
        if (busy) return;
        busy = true;
        try {
            sweep(app.ctx);
            digestIfDue(app.ctx);
            await deliver(app.ctx);
        } catch (err) {
            log(`background work failed: ${(err as Error).message}`);
        } finally {
            busy = false;
        }
    };
    const timers = [
        setInterval(() => void tick(), 5_000),
        setInterval(() => {
            if (!takeLease(app.db, owner, Date.now()))
                log("lost the database lease to another server");
            app.db.run("DELETE FROM events WHERE received_at < $t", {
                t: Date.now() - 7 * 86_400_000,
            });
        }, 30_000),
    ];
    log(
        `owlbox ${VERSION} listening on ${config.host}:${config.port}, served as ${config.baseUrl}`,
    );
    void tick();
    await new Promise<void>((resolve) => {
        const stop = () => {
            for (const t of timers) clearInterval(t);
            socket?.stop();
            server.close(() => resolve());
        };
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
    });
    await socket?.idle();
    releaseLease(app.db, owner);
    app.db.close();
    log("stopped");
    return 0;
}

export async function main(argv: string[], io: Io): Promise<number> {
    const [command, ...rest] = argv;
    const { positional, flags } = parseArgs(rest);
    try {
        switch (command) {
            case undefined:
            case "help":
            case "--help":
            case "-h":
                io.out(HELP);
                return 0;
            case "--version":
            case "version":
                io.out(`${VERSION}\n`);
                return 0;
            case "serve":
                return await serve(io);
            case "openapi":
                io.out(`${JSON.stringify(buildOpenApi(), null, 2)}\n`);
                return 0;
            case "manifest":
                io.out(
                    `${JSON.stringify(manifest(loadConfig(io.env).baseUrl, flags.get("name")), null, 2)}\n`,
                );
                return 0;
            case "ops":
                for (const [name, op] of COMMANDS)
                    io.out(
                        `${name.padEnd(22)}${op.summary}${isChange(op) ? "" : " (read-only)"}\n`,
                    );
                return 0;
            case "mcp": {
                const { client: c, close } = client(io);
                try {
                    await serveStdio(
                        new McpServer(c, { admin: flags.get("admin") === "true" }),
                        io.stdin ?? process.stdin,
                        io.stdout ?? process.stdout,
                    );
                } finally {
                    close();
                }
                return 0;
            }
            case "backup": {
                const file = positional[0];
                if (!file) throw new ConfigError("usage: owlbox backup FILE");
                const db = new Db(dbPath(io.env));
                try {
                    const r = backup(db, file);
                    io.out(`Backed up to ${r.file} (${r.bytes} bytes)\n`);
                } finally {
                    db.close();
                }
                return 0;
            }
            case "restore": {
                const file = positional[0];
                if (!file) throw new ConfigError("usage: owlbox restore FILE [--yes]");
                const summary = inspect(file);
                io.out(`${file} holds ${JSON.stringify(summary)}\n`);
                if (flags.get("yes") !== "true") {
                    io.err(
                        "Dry run: nothing was changed. Rerun with --yes to replace the database with it.\n",
                    );
                    return 0;
                }
                mkdirSync(loadConfig(io.env).dataDir, { recursive: true, mode: 0o700 });
                const r = restore(dbPath(io.env), file, Date.now(), (path) => new Db(path));
                io.out(
                    `Restored.${r.saved ? ` The previous database is saved as ${r.saved}` : ""}\n`,
                );
                return 0;
            }
            default: {
                const op = COMMANDS.get(command);
                if (op === undefined) {
                    io.err(`unknown command ${command}; see owlbox help\n`);
                    return 2;
                }
                return await runOperation(op, flags, io);
            }
        }
    } catch (err) {
        if (err instanceof ConfigError || err instanceof BackupError) {
            io.err(`${err.message}\n`);
            return 1;
        }
        throw err;
    }
}
