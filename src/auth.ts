import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "./db.ts";

export const SESSION_MS = 14 * 24 * 3_600_000;
export const LOGIN_LINK_MS = 15 * 60_000;

export function newSecret(bytes = 32): string {
    return randomBytes(bytes).toString("base64url");
}

export function sha256(text: string): string {
    return createHash("sha256").update(text).digest("base64url");
}

export function sameText(a: string, b: string): boolean {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
}

/** A path on this server, never another site: "/x" yes; "//evil.example", "/\\evil" or "x" no. */
export function localPath(next: string | null | undefined, fallback = "/"): string {
    if (typeof next !== "string" || !/^\/(?![/\\])[\x21-\x7e]*$/.test(next)) return fallback;
    // Never back into a sign-in step, which could swap a fresh session for someone else's.
    if (/^\/(auth|login|logout)(?:[/?#]|$)/.test(next) || /\/\.{1,2}(?:[/?#]|$)/.test(next))
        return fallback;
    return next;
}

/**
 * Sessions, one-time sign-in links, API tokens and signed values. Every secret token is stored
 * only as a SHA-256 hash.
 */
export class Auth {
    private readonly db: Db;
    private readonly key: string;
    private readonly now: () => number;

    constructor(db: Db, now: () => number) {
        this.db = db;
        this.key = db.meta("secret") as string;
        this.now = now;
    }

    sign(purpose: string, data: string): string {
        return createHmac("sha256", this.key).update(`${purpose}\u0000${data}`).digest("base64url");
    }

    checkSigned(purpose: string, data: string, mac: string | null | undefined): boolean {
        return typeof mac === "string" && sameText(mac, this.sign(purpose, data));
    }

    createSession(userId: number): string {
        const token = newSecret();
        const now = this.now();
        this.db.run("DELETE FROM sessions WHERE expires_at <= $now", { now });
        this.db.run(
            "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($h, $u, $now, $exp)",
            { h: sha256(token), u: userId, now, exp: now + SESSION_MS },
        );
        return token;
    }

    /** The active user a session belongs to; deactivating a user ends their sessions at once. */
    sessionUser(token: string | undefined): number | null {
        if (token === undefined || token.length > 200) return null;
        const row = this.db.get<{ user_id: number }>(
            `SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
             WHERE s.token_hash = $h AND s.expires_at > $now AND u.active = 1`,
            { h: sha256(token), now: this.now() },
        );
        return row?.user_id ?? null;
    }

    endSession(token: string | undefined): void {
        if (token !== undefined)
            this.db.run("DELETE FROM sessions WHERE token_hash = $h", { h: sha256(token) });
    }

    createLoginLink(userId: number): string {
        const token = newSecret();
        const now = this.now();
        this.db.run("DELETE FROM login_links WHERE expires_at <= $now", { now });
        this.db.run(
            "INSERT INTO login_links (token_hash, user_id, created_at, expires_at) VALUES ($h, $u, $now, $exp)",
            { h: sha256(token), u: userId, now, exp: now + LOGIN_LINK_MS },
        );
        return token;
    }

    /** Whether a sign-in link can still be used, without using it. */
    peekLoginLink(token: string): boolean {
        return (
            token.length < 200 &&
            this.db.get(
                "SELECT 1 FROM login_links WHERE token_hash = $h AND used_at IS NULL AND expires_at > $now",
                { h: sha256(token), now: this.now() },
            ) !== undefined
        );
    }

    /** Uses a sign-in link: once, before it expires, and only for an active user. */
    consumeLoginLink(token: string): number | null {
        if (token.length >= 200) return null;
        return this.db.tx(() => {
            const now = this.now();
            const h = sha256(token);
            const used = this.db.run(
                "UPDATE login_links SET used_at = $now WHERE token_hash = $h AND used_at IS NULL AND expires_at > $now",
                { h, now },
            );
            if (used.changes !== 1) return null;
            const row = this.db.get<{ user_id: number }>(
                `SELECT l.user_id FROM login_links l JOIN users u ON u.id = l.user_id
                 WHERE l.token_hash = $h AND u.active = 1`,
                { h },
            );
            return row?.user_id ?? null;
        });
    }

    createApiToken(userId: number, label: string): { id: number; token: string } {
        const token = `ob_${newSecret()}`;
        const { id } = this.db.run(
            "INSERT INTO api_tokens (user_id, token_hash, label, created_at) VALUES ($u, $h, $l, $now)",
            { u: userId, h: sha256(token), l: label, now: this.now() },
        );
        return { id, token };
    }

    apiTokenUser(token: string): number | null {
        if (!token.startsWith("ob_") || token.length > 200) return null;
        const h = sha256(token);
        const row = this.db.get<{ user_id: number }>(
            `SELECT t.user_id FROM api_tokens t JOIN users u ON u.id = t.user_id
             WHERE t.token_hash = $h AND u.active = 1`,
            { h },
        );
        if (row === undefined) return null;
        this.db.run("UPDATE api_tokens SET last_used_at = $now WHERE token_hash = $h", {
            h,
            now: this.now(),
        });
        return row.user_id;
    }
}
