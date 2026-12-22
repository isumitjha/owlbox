// Every API operation, in one table. The HTTP router, openapi.json, the CLI's commands and the
// MCP server's tools are all built from it, so none of them can drift from the others.

export type Method = "GET" | "POST" | "PATCH" | "DELETE";
export type ParamType = "string" | "integer" | "boolean";

export interface Param {
    name: string;
    in: "path" | "query" | "body";
    type: ParamType;
    required: boolean;
    description: string;
    enum?: readonly string[];
    /** Longest string, or largest integer. */
    max?: number;
    min?: number;
}

/** Who may call it: everyone, anyone signed in, admins, or only the local CLI. */
export type Access = "public" | "agent" | "admin" | "operator";

export interface Operation<N extends string = string> {
    name: N;
    method: Method;
    path: string;
    summary: string;
    access: Access;
    params: Param[];
    /** The schema in openapi.json that describes a successful answer. */
    result: string;
    /** Left out of the MCP server's tools: it hands out a secret, or its answer is a file. */
    secret?: true;
}

const param =
    (where: Param["in"], required: boolean) =>
    (name: string, type: ParamType, description: string, extra: Partial<Param> = {}): Param => ({
        name,
        in: where,
        type,
        required,
        description,
        ...extra,
    });
const p = param("path", true);
const q = param("query", false);
const b = param("body", false);
const req = { required: true };

function op<const N extends string>(
    name: N,
    method: Method,
    path: string,
    summary: string,
    access: Access,
    params: Param[],
    result: string,
    extra: { secret?: true } = {},
): Operation<N> {
    return { name, method, path, summary, access, params, result, ...extra };
}

export const STATUS_ENUM = ["open", "pending", "solved"] as const;

const TICKET = p("ticket", "integer", "Ticket ID", { min: 1 });
const FILTERS: Param[] = [
    q("account", "integer", "Only this account (its ID)", { min: 1 }),
    q("status", "string", "A status, active (open or pending; the default) or all", {
        enum: [...STATUS_ENUM, "active", "all"],
    }),
    q("assignee", "string", "me, none, or a person's ID", { max: 20 }),
    q("breached", "boolean", "Only tickets that missed a first-response or resolution target"),
    q("q", "string", "Words in the title", { max: 200 }),
    q(
        "since",
        "string",
        "Only tickets created on or after this day (2026-11-01; inbox time zone)",
        {
            max: 10,
        },
    ),
    q("until", "string", "Only tickets created on or before this day (2026-11-30)", { max: 10 }),
];
const PAGE = [
    q("limit", "integer", "At most this many (default 50)", { min: 1, max: 200 }),
    q("offset", "integer", "Skip this many", { min: 0, max: 1_000_000 }),
];
const ACCOUNT_FIELDS = [
    b("firstResponseMinutes", "integer", "First-response target in minutes; 0 for none", {
        min: 0,
        max: 525_600,
    }),
    b("resolutionMinutes", "integer", "Resolution target in minutes; 0 for none", {
        min: 0,
        max: 525_600,
    }),
    b("hours", "string", 'Business hours such as "Mon-Fri 09:00-17:00 Europe/Berlin", or 24/7', {
        max: 100,
    }),
    b(
        "holidays",
        "string",
        "Dates such as 2026-12-25, separated by commas, on which business hours don't count; empty for none",
        { max: 4_000 },
    ),
];
const ROLE = { enum: ["admin", "agent"] };

export const OPERATIONS = [
    op("health", "GET", "/api/health", "Server health and version", "public", [], "Health"),
    op("getMe", "GET", "/api/me", "Who is asking", "agent", [], "Me"),
    op(
        "listTickets",
        "GET",
        "/api/tickets",
        "List tickets, newest first",
        "agent",
        [...FILTERS, ...PAGE],
        "TicketList",
    ),
    op(
        "exportTickets",
        "GET",
        "/api/tickets/export",
        "Every ticket that matches the filters, as CSV",
        "agent",
        FILTERS,
        "Csv",
        { secret: true },
    ),
    op(
        "getTicket",
        "GET",
        "/api/tickets/{ticket}",
        "A ticket with its thread, issues and activity",
        "agent",
        [TICKET],
        "TicketDetail",
    ),
    op(
        "updateTicket",
        "PATCH",
        "/api/tickets/{ticket}",
        "Change a ticket's status or assignee",
        "agent",
        [
            TICKET,
            b("status", "string", "open, pending or solved", { enum: STATUS_ENUM }),
            b("assignee", "string", "me, none, or a person's ID", { max: 20 }),
        ],
        "TicketResult",
    ),
    op(
        "createIssue",
        "POST",
        "/api/tickets/{ticket}/issues",
        "Create a GitHub or Linear issue from a ticket",
        "agent",
        [
            TICKET,
            b("provider", "string", "github or linear", { ...req, enum: ["github", "linear"] }),
            b("title", "string", "The issue's title (default: account and ticket title)", {
                max: 200,
            }),
        ],
        "IssueResult",
    ),
    op("listAccounts", "GET", "/api/accounts", "Customer accounts", "agent", [], "AccountList"),
    op(
        "createAccount",
        "POST",
        "/api/accounts",
        "Add a customer account with its response targets",
        "admin",
        [b("name", "string", "The customer's name", { ...req, max: 80 }), ...ACCOUNT_FIELDS],
        "AccountResult",
    ),
    op(
        "updateAccount",
        "PATCH",
        "/api/accounts/{account}",
        "Change an account; new targets apply to new tickets",
        "admin",
        [
            p("account", "integer", "Account ID", { min: 1 }),
            b("name", "string", "The customer's name", { max: 80 }),
            ...ACCOUNT_FIELDS,
        ],
        "AccountResult",
    ),
    op("listChannels", "GET", "/api/channels", "Customer channels", "admin", [], "ChannelList"),
    op(
        "addChannel",
        "POST",
        "/api/channels",
        "Mark a Slack channel as a customer channel of an account",
        "admin",
        [
            b("channel", "string", "Slack channel ID, such as C0123ABCD", { ...req, max: 24 }),
            b("account", "integer", "Account ID", { ...req, min: 1 }),
        ],
        "ChannelResult",
    ),
    op(
        "removeChannel",
        "DELETE",
        "/api/channels/{channel}",
        "Stop making tickets from a channel (its tickets stay)",
        "admin",
        [p("channel", "string", "Slack channel ID", { max: 24 })],
        "Removed",
    ),
    op("listUsers", "GET", "/api/users", "People who use the inbox", "agent", [], "UserList"),
    op(
        "addUser",
        "POST",
        "/api/users",
        "Let a member of your Slack workspace use the inbox",
        "admin",
        [
            b("slackUser", "string", "Slack member ID, such as U0123ABCD", { ...req, max: 24 }),
            b("role", "string", "agent (the default) or admin", ROLE),
            b("name", "string", "Display name (default: their Slack name)", { max: 80 }),
        ],
        "UserResult",
    ),
    op(
        "updateUser",
        "PATCH",
        "/api/users/{user}",
        "Change someone's role, or deactivate them",
        "admin",
        [
            p("user", "integer", "Person ID", { min: 1 }),
            b("role", "string", "agent or admin", ROLE),
            b(
                "active",
                "boolean",
                "false signs them out everywhere, revokes their API tokens and unassigns their tickets",
            ),
        ],
        "UserResult",
    ),
    op(
        "createLoginLink",
        "POST",
        "/api/login-links",
        "A one-time sign-in link (local CLI only); creates the person as an admin if needed",
        "operator",
        [
            b("slackUser", "string", "Slack member ID, such as U0123ABCD", { ...req, max: 24 }),
            b("role", "string", "Role if the person is new (default admin)", ROLE),
            b("name", "string", "Display name if the person is new", { max: 80 }),
        ],
        "LoginLink",
        { secret: true },
    ),
    op(
        "getSettings",
        "GET",
        "/api/settings",
        "Settings and connection status",
        "admin",
        [],
        "Settings",
    ),
    op(
        "updateSettings",
        "PATCH",
        "/api/settings",
        "Change settings; an empty value clears one",
        "admin",
        [
            b(
                "alertChannel",
                "string",
                "Internal channel for ticket cards, late alerts and the digest",
                {
                    max: 24,
                },
            ),
            b("digestTime", "string", "Daily digest time such as 09:00; empty turns it off", {
                max: 5,
            }),
            b(
                "timeZone",
                "string",
                "Time zone for the digest and the inbox, such as Europe/Berlin",
                {
                    max: 64,
                },
            ),
            b("githubRepo", "string", "owner/repository for new GitHub issues", { max: 140 }),
            b("linearTeam", "string", "Linear team ID for new Linear issues", { max: 64 }),
        ],
        "Settings",
    ),
    op(
        "listAudit",
        "GET",
        "/api/audit",
        "The audit log of changes, newest first",
        "admin",
        [q("ticket", "integer", "Only this ticket", { min: 1 }), ...PAGE],
        "AuditList",
    ),
    op(
        "sendDigest",
        "POST",
        "/api/digest",
        "Post the digest to the alert channel now",
        "admin",
        [],
        "Digest",
    ),
    op("listApiTokens", "GET", "/api/me/tokens", "Your API tokens", "agent", [], "TokenList"),
    op(
        "createApiToken",
        "POST",
        "/api/me/tokens",
        "Create an API token that acts as you",
        "agent",
        [b("label", "string", "What it is for", { ...req, max: 60 })],
        "NewToken",
        { secret: true },
    ),
    op(
        "revokeApiToken",
        "DELETE",
        "/api/me/tokens/{token}",
        "Revoke one of your API tokens",
        "agent",
        [p("token", "integer", "Token ID", { min: 1 })],
        "Removed",
    ),
];

export type OpName = (typeof OPERATIONS)[number]["name"];

export const BY_NAME = new Map<string, Operation>(OPERATIONS.map((o) => [o.name, o]));

/** Whether an operation changes something; those can run as dry runs. */
export const isChange = (o: Operation) => o.method !== "GET";
