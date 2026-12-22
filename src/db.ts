import { randomBytes } from "node:crypto";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

// node:sqlite is still marked experimental in Node 24 and 26; this module is the only place
// that touches it.

export const APP_ID = "owlbox";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lease (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);
-- A customer. Targets are in minutes, counted inside business hours when the account has them.
CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    first_response_minutes INTEGER,
    resolution_minutes INTEGER,
    hours TEXT,
    -- Dates such as 2026-12-25, comma-separated, when the business hours don't count.
    holidays TEXT,
    created_at INTEGER NOT NULL
);
-- Slack channels whose new top-level messages from customers become tickets.
CREATE TABLE IF NOT EXISTS channels (
    id TEXT PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts (id),
    name TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
);
-- People who may use the inbox. Each is a member of your own Slack workspace.
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    slack_user_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'agent')),
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
);
-- What Slack said about a member (yours or a customer's), for names and for telling them apart.
CREATE TABLE IF NOT EXISTS people (
    slack_user_id TEXT PRIMARY KEY,
    team_id TEXT,
    enterprise_id TEXT,
    name TEXT NOT NULL,
    guest INTEGER NOT NULL DEFAULT 0,
    bot INTEGER NOT NULL DEFAULT 0,
    fetched_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts (id),
    channel_id TEXT NOT NULL,
    ts TEXT NOT NULL,
    requester_id TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'pending', 'solved')),
    assignee_id INTEGER REFERENCES users (id),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    first_response_at INTEGER,
    first_response_due INTEGER,
    first_breached_at INTEGER,
    -- The resolution deadline while the clock runs; while it is paused (pending or solved),
    -- resolution_left holds the business time that was left.
    resolution_due INTEGER,
    resolution_left INTEGER,
    resolution_breached_at INTEGER,
    solved_at INTEGER,
    card_channel TEXT,
    card_ts TEXT,
    UNIQUE (channel_id, ts)
);
CREATE INDEX IF NOT EXISTS tickets_status ON tickets (status, created_at);
CREATE INDEX IF NOT EXISTS tickets_account ON tickets (account_id, status);
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    ticket_id INTEGER NOT NULL REFERENCES tickets (id) ON DELETE CASCADE,
    channel_id TEXT NOT NULL,
    ts TEXT NOT NULL,
    author_id TEXT NOT NULL,
    internal INTEGER NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    edited_at INTEGER,
    deleted_at INTEGER,
    UNIQUE (channel_id, ts)
);
CREATE INDEX IF NOT EXISTS messages_ticket ON messages (ticket_id, ts);
-- Slack event IDs already handled, so a retried delivery changes nothing.
CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    received_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS issues (
    id INTEGER PRIMARY KEY,
    ticket_id INTEGER NOT NULL REFERENCES tickets (id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider IN ('github', 'linear')),
    key TEXT NOT NULL,
    url TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
-- Messages waiting to be posted to Slack. Alerts are queued in the same transaction that marks
-- the breach, so each is queued once, even across restarts. Cards, alerts and the digest are
-- written when they are sent, from the tickets as they are then, so no customer text waits here;
-- only private notes (fixed text) keep their text.
CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('card', 'alert', 'digest', 'ephemeral')),
    channel TEXT,
    user_id TEXT,
    clock TEXT CHECK (clock IN ('first', 'resolution')),
    text TEXT NOT NULL DEFAULT '',
    ticket_id INTEGER REFERENCES tickets (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    send_after INTEGER NOT NULL,
    sent_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
);
CREATE INDEX IF NOT EXISTS outbox_pending ON outbox (sent_at, send_after);
CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    -- user:<id>, slack:<member ID>, cli or owlbox; the name is kept as it was at the time.
    actor TEXT NOT NULL,
    actor_name TEXT NOT NULL,
    action TEXT NOT NULL,
    ticket_id INTEGER REFERENCES tickets (id) ON DELETE SET NULL,
    detail TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS audit_ticket ON audit (ticket_id, id);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS login_links (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
);
CREATE TABLE IF NOT EXISTS api_tokens (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
);
`;

export type Params = Record<string, SQLInputValue>;

/** A SQLite database with statement caching and nestable transactions. */
export class Db {
    readonly sql: DatabaseSync;
    private readonly statements = new Map<string, StatementSync>();
    private depth = 0;

    constructor(path: string) {
        this.sql = new DatabaseSync(path);
        this.sql.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
        if (path !== ":memory:") this.sql.exec("PRAGMA journal_mode = WAL;");
        this.sql.exec(SCHEMA);
        // Databases made before accounts had holidays get the column here.
        if (
            !this.all<{ name: string }>("PRAGMA table_info(accounts)").some(
                (c) => c.name === "holidays",
            )
        )
            this.sql.exec("ALTER TABLE accounts ADD COLUMN holidays TEXT");
        const app = this.get<{ value: string }>("SELECT value FROM meta WHERE key = 'app'");
        if (app === undefined) {
            this.run("INSERT INTO meta (key, value) VALUES ('app', $app), ('schema', '1')", {
                app: APP_ID,
            });
        } else if (app.value !== APP_ID) {
            throw new Error(`${path} belongs to another application`);
        }
        if (this.meta("secret") === null) this.setMeta("secret", randomBytes(32).toString("hex"));
    }

    private prepare(sql: string): StatementSync {
        let stmt = this.statements.get(sql);
        if (stmt === undefined) {
            stmt = this.sql.prepare(sql);
            this.statements.set(sql, stmt);
        }
        return stmt;
    }

    get<T>(sql: string, params: Params = {}): T | undefined {
        return this.prepare(sql).get(params) as T | undefined;
    }

    all<T>(sql: string, params: Params = {}): T[] {
        return this.prepare(sql).all(params) as T[];
    }

    run(sql: string, params: Params = {}): { changes: number; id: number } {
        const r = this.prepare(sql).run(params);
        return { changes: Number(r.changes), id: Number(r.lastInsertRowid) };
    }

    meta(key: string): string | null {
        return (
            this.get<{ value: string }>("SELECT value FROM meta WHERE key = $key", { key })
                ?.value ?? null
        );
    }

    setMeta(key: string, value: string | null): void {
        if (value === null) {
            this.run("DELETE FROM meta WHERE key = $key", { key });
            return;
        }
        this.run(
            "INSERT INTO meta (key, value) VALUES ($key, $value) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            { key, value },
        );
    }

    /** Runs `fn` in a transaction (a savepoint when nested): all of it happens or none of it. */
    tx<T>(fn: () => T): T {
        return this.scoped(fn, false);
    }

    /** Runs `fn` and then undoes every change it made: a dry run with real validation. */
    rollback<T>(fn: () => T): T {
        return this.scoped(fn, true);
    }

    private scoped<T>(fn: () => T, undo: boolean): T {
        const name = `sp${this.depth}`;
        this.sql.exec(this.depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${name}`);
        this.depth++;
        try {
            const result = fn();
            this.depth--;
            if (undo) this.abort(name);
            else this.sql.exec(this.depth === 0 ? "COMMIT" : `RELEASE ${name}`);
            return result;
        } catch (err) {
            this.depth--;
            this.abort(name);
            throw err;
        }
    }

    private abort(name: string): void {
        if (this.depth === 0) this.sql.exec("ROLLBACK");
        else this.sql.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
    }

    close(): void {
        this.statements.clear();
        this.sql.close();
    }
}
