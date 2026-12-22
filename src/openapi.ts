import { isChange, OPERATIONS, type Param, STATUS_ENUM } from "./operations.ts";

// openapi.json is generated from the operations table (`owlbox openapi`), and a test checks
// that the committed file matches.

type Schema = Record<string, unknown>;

const str = { type: "string" };
const int = { type: "integer" };
const bool = { type: "boolean" };
const nullable = (s: Schema) => ({ ...s, nullable: true });
const time = { type: "string", format: "date-time" };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const obj = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({
    type: "object",
    properties,
    required,
});
const list = (key: string, item: Schema, extra: Record<string, Schema> = {}) =>
    obj({ [key]: { type: "array", items: item }, ...extra });
const named = obj({ id: str, name: str });
const free = { type: "object", additionalProperties: true };

const SCHEMAS: Record<string, Schema> = {
    Error: obj({ error: str }),
    Health: obj({ status: str, name: str, version: str }),
    User: obj({
        id: int,
        slackUserId: str,
        name: str,
        role: { type: "string", enum: ["admin", "agent"] },
        active: bool,
        createdAt: time,
    }),
    Me: obj({ user: nullable(ref("User")), operator: bool }),
    UserList: list("users", ref("User")),
    UserResult: obj({ user: ref("User") }),
    Ticket: obj({
        id: int,
        url: str,
        title: str,
        status: { type: "string", enum: [...STATUS_ENUM] },
        account: obj({ id: int, name: str }),
        channel: named,
        slackTs: { type: "string", description: "The Slack timestamp of the first message" },
        requester: named,
        assignee: nullable(obj({ id: int, name: str })),
        createdAt: time,
        updatedAt: time,
        solvedAt: nullable(time),
        firstResponse: obj({ due: nullable(time), at: nullable(time), breached: bool }),
        resolution: obj({
            due: nullable({ ...time, description: "Null while the clock is paused or off" }),
            pausedWithMinutesLeft: nullable(int),
            breached: bool,
        }),
        breached: { type: "boolean", description: "Missed either target" },
    }),
    TicketList: list("tickets", ref("Ticket"), { hasMore: bool }),
    TicketResult: obj({ ticket: ref("Ticket") }),
    Message: obj({
        ts: str,
        author: named,
        internal: { type: "boolean", description: "Written by your own team" },
        text: { type: "string", description: "As Slack sent it (mrkdwn)" },
        plain: str,
        createdAt: time,
        editedAt: nullable(time),
        deleted: bool,
    }),
    Issue: obj({ provider: { type: "string", enum: ["github", "linear"] }, key: str, url: str }),
    TicketDetail: obj({
        ticket: ref("Ticket"),
        messages: { type: "array", items: ref("Message") },
        issues: { type: "array", items: { ...ref("Issue") } },
        activity: {
            type: "array",
            items: obj({ at: time, actor: str, action: str, detail: free }),
        },
    }),
    IssueResult: {
        description: "The new issue, or in a dry run the plan: what would be sent, and where",
        type: "object",
        properties: {
            issue: obj({ provider: str, key: str, url: str, title: str }),
            plan: obj({
                provider: str,
                target: str,
                title: str,
                body: str,
                request: str,
                tokenConfigured: bool,
            }),
        },
    },
    Account: obj({
        id: int,
        name: str,
        firstResponseMinutes: nullable(int),
        resolutionMinutes: nullable(int),
        hours: str,
        holidays: { type: "array", items: { type: "string", format: "date" } },
        channels: int,
        openTickets: int,
        createdAt: time,
    }),
    AccountList: list("accounts", ref("Account")),
    AccountResult: obj({ account: ref("Account") }),
    Channel: obj({ id: str, name: str, account: obj({ id: int, name: str }), createdAt: time }),
    ChannelList: list("channels", ref("Channel")),
    ChannelResult: obj({
        channel: obj({ id: str, name: str, account: obj({ id: int, name: str }) }),
        warnings: { type: "array", items: str },
    }),
    Removed: obj({ removed: { oneOf: [str, int] } }),
    LoginLink: obj({ url: str, expiresAt: time, user: ref("User") }),
    Settings: obj({
        alertChannel: nullable(str),
        digestTime: nullable(str),
        timeZone: str,
        githubRepo: nullable(str),
        linearTeam: nullable(str),
        slack: obj({
            configured: bool,
            socket: str,
            teamId: nullable(str),
            botUserId: nullable(str),
        }),
        signInWithSlack: bool,
        tokens: obj({ github: bool, linear: bool }),
        failedMessages: int,
    }),
    AuditList: list(
        "entries",
        obj({
            id: int,
            at: time,
            actor: named,
            action: str,
            ticketId: nullable(int),
            detail: free,
        }),
        { hasMore: bool },
    ),
    Digest: obj({ channel: str, text: str }),
    TokenList: list(
        "tokens",
        obj({ id: int, label: str, createdAt: time, lastUsedAt: nullable(time) }),
    ),
    NewToken: obj({ id: int, label: str, token: { type: "string", description: "Shown once" } }),
};

function paramSchema(p: Param): Schema {
    return {
        type: p.type,
        ...(p.enum ? { enum: [...p.enum] } : {}),
        ...(p.max !== undefined
            ? p.type === "string"
                ? { maxLength: p.max }
                : { maximum: p.max }
            : {}),
        ...(p.min !== undefined ? { minimum: p.min } : {}),
    };
}

const ACCESS: Record<string, string> = {
    public: "Anyone.",
    agent: "Anyone signed in.",
    admin: "Admins.",
    operator: "Only the owlbox CLI on the server.",
};

export function buildOpenApi(serverUrl?: string): Record<string, unknown> {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const op of OPERATIONS) {
        const body = op.params.filter((p) => p.in === "body");
        const parameters: Schema[] = op.params
            .filter((p) => p.in !== "body")
            .map((p) => ({
                name: p.name,
                in: p.in,
                required: p.required,
                description: p.description,
                schema: paramSchema(p),
            }));
        if (isChange(op))
            parameters.push({
                name: "dryRun",
                in: "query",
                required: false,
                description: "Validate and show the result without changing anything",
                schema: bool,
            });
        const success =
            op.result === "Csv"
                ? { description: "CSV", content: { "text/csv": { schema: str } } }
                : {
                      description: "Success",
                      content: { "application/json": { schema: ref(op.result) } },
                  };
        const error = { content: { "application/json": { schema: ref("Error") } } };
        paths[op.path] ??= {};
        (paths[op.path] as Record<string, unknown>)[op.method.toLowerCase()] = {
            operationId: op.name,
            summary: op.summary,
            description: `Access: ${ACCESS[op.access]}`,
            ...(op.access === "public" ? { security: [] } : {}),
            ...(parameters.length ? { parameters } : {}),
            ...(body.length
                ? {
                      requestBody: {
                          required: body.some((p) => p.required),
                          content: {
                              "application/json": {
                                  schema: obj(
                                      Object.fromEntries(
                                          body.map((p) => [
                                              p.name,
                                              { ...paramSchema(p), description: p.description },
                                          ]),
                                      ),
                                      body.filter((p) => p.required).map((p) => p.name),
                                  ),
                              },
                          },
                      },
                  }
                : {}),
            responses: {
                [/^(create|add)/.test(op.name) ? "201" : "200"]: success,
                "400": { description: "Invalid parameters", ...error },
                "401": { description: "Sign in first", ...error },
                "403": { description: "Not allowed", ...error },
                "429": { description: "Too many requests", ...error },
            },
        };
    }
    return {
        openapi: "3.0.3",
        info: {
            title: "owlbox",
            description:
                "The owlbox API. Every page of the inbox, the CLI and the MCP server use it. Changes accept ?dryRun=true.",
            license: { name: "AGPL-3.0-only" },
            version: "1",
        },
        ...(serverUrl ? { servers: [{ url: serverUrl }] } : {}),
        security: [{ bearer: [] }, { session: [] }],
        paths,
        components: {
            securitySchemes: {
                bearer: { type: "http", scheme: "bearer", description: "An API token (ob_…)" },
                session: {
                    type: "apiKey",
                    in: "cookie",
                    name: "__Host-ob_session",
                    description: "A browser session; changes also need the x-csrf-token header",
                },
            },
            schemas: SCHEMAS,
        },
    };
}
