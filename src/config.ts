import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Credentials, read from the environment only. They are never stored in the database or logged. */
export interface Secrets {
    /** Bot token (xoxb-…) for Slack's Web API. */
    slackBot: string | null;
    /** App-level token (xapp-…) with connections:write, for Socket Mode. */
    slackApp: string | null;
    /** For Sign in with Slack. */
    slackClientId: string | null;
    slackClientSecret: string | null;
    github: string | null;
    linear: string | null;
}

export interface Config {
    dataDir: string;
    dbPath: string;
    baseUrl: string;
    host: string;
    port: number;
    trustProxy: boolean;
    /** Slack team IDs that count as your own organisation, besides the one the bot belongs to. */
    internalTeams: string[];
    secrets: Secrets;
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

/** A setting, or its value read from the file named by NAME_FILE (for container secrets). */
function secret(env: Env, name: string): string | null {
    const file = env[`${name}_FILE`];
    if (file) {
        try {
            return readFileSync(file, "utf8").trim() || null;
        } catch {
            throw new ConfigError(`${name}_FILE names a file that can't be read`);
        }
    }
    return env[name]?.trim() || null;
}

/** Checks a token's shape. The message names the variable, never the value. */
function token(env: Env, name: string, prefix: string): string | null {
    const value = secret(env, name);
    if (value !== null && !value.startsWith(prefix))
        throw new ConfigError(`${name} must be a token that starts with ${prefix}`);
    return value;
}

export function dataDir(env: Env): string {
    return resolve(env.OWLBOX_DATA_DIR || "./data");
}

export function dbPath(env: Env): string {
    return join(dataDir(env), "owlbox.db");
}

export function loadSecrets(env: Env): Secrets {
    return {
        slackBot: token(env, "SLACK_BOT_TOKEN", "xoxb-"),
        slackApp: token(env, "SLACK_APP_TOKEN", "xapp-"),
        slackClientId: secret(env, "SLACK_CLIENT_ID"),
        slackClientSecret: secret(env, "SLACK_CLIENT_SECRET"),
        github: secret(env, "GITHUB_TOKEN"),
        linear: secret(env, "LINEAR_API_KEY"),
    };
}

export function loadConfig(env: Env): Config {
    const raw = (env.OWLBOX_BASE_URL || "http://localhost:8080").replace(/\/+$/, "");
    let base: URL;
    try {
        base = new URL(raw);
    } catch {
        throw new ConfigError(`OWLBOX_BASE_URL is not a URL: ${raw}`);
    }
    if (
        (base.protocol !== "https:" && base.protocol !== "http:") ||
        base.pathname !== "/" ||
        base.search ||
        base.hash ||
        base.username ||
        base.password
    ) {
        throw new ConfigError(
            "OWLBOX_BASE_URL must be an origin such as https://support.example.com, without a path",
        );
    }
    const port = Number(env.OWLBOX_PORT || 8080);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new ConfigError("OWLBOX_PORT must be a port number");
    const internalTeams = (env.OWLBOX_INTERNAL_TEAMS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    for (const t of internalTeams) {
        if (!/^[TE][A-Z0-9]{2,20}$/.test(t))
            throw new ConfigError(
                `OWLBOX_INTERNAL_TEAMS: ${t} is not a Slack team ID such as T0123`,
            );
    }
    const secrets = loadSecrets(env);
    if ((secrets.slackClientId === null) !== (secrets.slackClientSecret === null))
        throw new ConfigError("set both SLACK_CLIENT_ID and SLACK_CLIENT_SECRET, or neither");
    return {
        dataDir: dataDir(env),
        dbPath: dbPath(env),
        baseUrl: base.origin,
        host: env.OWLBOX_HOST || "127.0.0.1",
        port,
        trustProxy: ["1", "true", "yes"].includes((env.OWLBOX_TRUST_PROXY ?? "").toLowerCase()),
        internalTeams,
        secrets,
    };
}
