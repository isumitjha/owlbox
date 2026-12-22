import * as admin from "./core/admin.ts";
import { type Ctx, isAdmin, type P, userById, type Viewer } from "./core/context.ts";
import * as issues from "./core/issues.ts";
import * as tickets from "./core/tickets.ts";
import { ApiError, badRequest, forbidden } from "./errors.ts";
import {
    BY_NAME,
    isChange,
    OPERATIONS,
    type Operation,
    type OpName,
    type Param,
} from "./operations.ts";
import { VERSION } from "./version.ts";

/** Who is calling. */
export type Principal =
    | { kind: "operator" }
    | { kind: "anonymous" }
    | { kind: "user"; userId: number; via: "session" | "token" };

export interface CallResult {
    status: number;
    data: unknown;
    retryAfter?: number;
}

/**
 * An operation's rules. `pre` runs first, outside the transaction, for anything that waits on
 * Slack, GitHub or Linear; `run` then makes the change in one transaction (rolled back in a dry
 * run) and receives what `pre` returned.
 */
interface Handler {
    // biome-ignore lint/suspicious/noExplicitAny: each handler declares what its pre returns
    run: (ctx: Ctx, v: Viewer, p: P, pre: any) => unknown;
    pre?: (ctx: Ctx, v: Viewer, p: P, dryRun: boolean) => Promise<unknown>;
}

const HANDLERS: Record<Exclude<OpName, "health">, Handler> = {
    getMe: { run: admin.getMe },
    listTickets: { run: tickets.listTickets },
    exportTickets: { run: tickets.exportTickets },
    getTicket: { run: tickets.getTicket },
    updateTicket: { run: tickets.updateTicket },
    createIssue: { run: issues.createIssue, pre: issues.createIssuePre },
    listAccounts: { run: admin.listAccounts },
    createAccount: { run: admin.createAccount },
    updateAccount: { run: admin.updateAccount },
    listChannels: { run: admin.listChannels },
    addChannel: { run: admin.addChannel, pre: admin.addChannelPre },
    removeChannel: { run: admin.removeChannel },
    listUsers: { run: admin.listUsers },
    addUser: { run: admin.addUser, pre: admin.memberPre },
    updateUser: { run: admin.updateUser },
    createLoginLink: { run: admin.createLoginLink, pre: admin.memberPre },
    getSettings: { run: admin.getSettings },
    updateSettings: { run: admin.updateSettings, pre: admin.updateSettingsPre },
    listAudit: { run: admin.listAudit },
    sendDigest: { run: admin.sendDigest },
    listApiTokens: { run: admin.listApiTokens },
    createApiToken: { run: admin.createApiToken },
    revokeApiToken: { run: admin.revokeApiToken },
};

const TRUE = new Set(["true", "1", "on", "yes"]);
const FALSE = new Set(["false", "0", "off", "no"]);

/**
 * Checks one value against its declared type. `loose` accepts the string forms that URLs,
 * forms and command lines carry ("12", "true").
 */
function coerce(param: Param, value: unknown, loose: boolean): unknown {
    const fail = (what: string) => badRequest(`${param.name} must be ${what}`);
    switch (param.type) {
        case "string": {
            if (typeof value !== "string") throw fail("a string");
            if (param.max !== undefined && value.length > param.max)
                throw fail(`at most ${param.max} characters`);
            if (param.enum && !param.enum.includes(value))
                throw fail(`one of ${param.enum.join(", ")}`);
            return value;
        }
        case "integer": {
            const n =
                loose && typeof value === "string" && /^-?\d{1,16}$/.test(value.trim())
                    ? Number(value)
                    : value;
            if (typeof n !== "number" || !Number.isSafeInteger(n)) throw fail("an integer");
            if (param.min !== undefined && n < param.min) throw fail(`at least ${param.min}`);
            if (param.max !== undefined && n > param.max) throw fail(`at most ${param.max}`);
            return n;
        }
        case "boolean": {
            if (typeof value === "boolean") return value;
            if (loose && typeof value === "string" && TRUE.has(value)) return true;
            if (loose && typeof value === "string" && FALSE.has(value)) return false;
            throw fail("true or false");
        }
    }
}

const DRY_RUN: Param = {
    name: "dryRun",
    in: "body",
    type: "boolean",
    required: false,
    description: "",
};

/** Validates a call's parameters against the operation's table entry. Unknown names are errors. */
export function validate(
    op: Operation,
    raw: P,
    fromStrings: boolean,
): { params: P; dryRun: boolean } {
    const known = new Map(op.params.map((p) => [p.name, p]));
    if (isChange(op)) known.set("dryRun", DRY_RUN);
    for (const key of Object.keys(raw)) {
        if (!known.has(key)) throw badRequest(`unknown parameter ${key}`);
    }
    const params: P = {};
    for (const param of known.values()) {
        let value = Object.hasOwn(raw, param.name) ? raw[param.name] : undefined;
        const loose = fromStrings || param.in !== "body";
        // An empty query or path value means "not given"; an empty body string is a value
        // (it clears a setting).
        if (value === null || (param.in !== "body" && value === "")) value = undefined;
        if (value === undefined) {
            if (param.required) throw badRequest(`${param.name} is required`);
            continue;
        }
        params[param.name] = coerce(param, value, loose);
    }
    const dryRun = params.dryRun === true;
    delete params.dryRun;
    return { params, dryRun };
}

interface Route {
    op: Operation;
    pattern: RegExp;
    names: string[];
}

/** The JSON API: every operation in OPERATIONS, with its access rules and dry runs. */
export class Api {
    readonly ctx: Ctx;
    private readonly routes: Route[];

    constructor(ctx: Ctx) {
        this.ctx = ctx;
        // Literal paths first, so /api/tickets/export is never read as ticket "export".
        this.routes = OPERATIONS.map((op) => {
            const names: string[] = [];
            const source = op.path.replace(/\{(\w+)\}/g, (_m, name: string) => {
                names.push(name);
                return "([^/]+)";
            });
            return { op, pattern: new RegExp(`^${source}$`), names };
        }).sort((a, b) => a.names.length - b.names.length);
    }

    /** The operation for a request path, its path parameters, or "method" if only the method is wrong. */
    match(
        method: string,
        path: string,
    ): { op: Operation; params: Record<string, string> } | "method" | null {
        let wrongMethod = false;
        for (const route of this.routes) {
            const m = route.pattern.exec(path);
            if (!m) continue;
            if (route.op.method !== method) {
                wrongMethod = true;
                continue;
            }
            const params: Record<string, string> = {};
            route.names.forEach((name, i) => {
                params[name] = decodeURIComponent(m[i + 1] as string);
            });
            return { op: route.op, params };
        }
        return wrongMethod ? "method" : null;
    }

    viewer(principal: Principal, ip: string): Viewer {
        if (principal.kind === "operator") return { user: null, operator: true, ip };
        if (principal.kind === "user") {
            const user = userById(this.ctx, principal.userId);
            if (user !== null && user.active === 1) return { user, operator: false, ip };
        }
        return { user: null, operator: false, ip };
    }

    /** Calls one operation. Errors the caller can act on become a status and a message. */
    async call(
        principal: Principal,
        ip: string,
        name: string,
        raw: P,
        fromStrings = false,
    ): Promise<CallResult> {
        try {
            const op = BY_NAME.get(name);
            if (op === undefined) throw new ApiError(404, `no operation called ${name}`);
            const { params, dryRun } = validate(op, raw, fromStrings);
            return await this.run(op, this.viewer(principal, ip), params, dryRun);
        } catch (err) {
            if (err instanceof ApiError) {
                return {
                    status: err.status,
                    data: { error: err.message },
                    ...(err.retryAfter === null ? {} : { retryAfter: err.retryAfter }),
                };
            }
            if (err instanceof URIError) return { status: 400, data: { error: "malformed URL" } };
            throw err;
        }
    }

    private async run(op: Operation, v: Viewer, params: P, dryRun: boolean): Promise<CallResult> {
        const ctx = this.ctx;
        if (op.name === "health") {
            ctx.db.get("SELECT 1");
            return { status: 200, data: { status: "ok", name: "owlbox", version: VERSION } };
        }
        if (op.access === "operator" && !v.operator)
            throw forbidden("only the owlbox CLI on the server can do this");
        if (op.access !== "public" && !v.operator && v.user === null)
            throw new ApiError(401, "sign in first");
        if (op.access === "admin" && !isAdmin(v)) throw forbidden("only admins can do this");
        const handler = HANDLERS[op.name as keyof typeof HANDLERS];
        const pre = handler.pre ? await handler.pre(ctx, v, params, dryRun) : undefined;
        const work = () => handler.run(ctx, v, params, pre);
        if (!isChange(op)) return { status: 200, data: work() };
        if (dryRun) return { status: 200, data: { dryRun: true, result: ctx.db.rollback(work) } };
        return { status: /^(create|add)/.test(op.name) ? 201 : 200, data: ctx.db.tx(work) };
    }
}
