import { ApiError, badRequest } from "../errors.ts";
import { plainText } from "../slack/mrkdwn.ts";
import { clip, redact } from "../text.ts";
import {
    actorOf,
    audit,
    type Ctx,
    iso,
    line,
    type P,
    requireUser,
    setting,
    type Viewer,
} from "./context.ts";
import { nameOf, names } from "./people.ts";
import { visibleTicket } from "./tickets.ts";

// "Create a GitHub or Linear issue from a ticket". Tokens come from the environment
// (GITHUB_TOKEN, LINEAR_API_KEY) and are never written to the database; only the new issue's
// link is. Customer text and names go inside a code fence, so it can't mention people, link
// anywhere or load images in the issue.

const API_TIMEOUT_MS = 15_000;

/** A Markdown code fence longer than any run of backticks in `text`. */
function fenced(text: string): string {
    const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((r) => r.length));
    const fence = "`".repeat(longest + 1);
    return `${fence}text\n${text}\n${fence}`;
}

export interface IssuePlan {
    provider: "github" | "linear";
    target: string;
    title: string;
    body: string;
    request: string;
    tokenConfigured: boolean;
}

function plan(ctx: Ctx, p: P): IssuePlan {
    const t = visibleTicket(ctx, p.ticket);
    const provider = p.provider as "github" | "linear";
    const first = ctx.db.get<{ text: string }>(
        "SELECT text FROM messages WHERE ticket_id = $t ORDER BY created_at, id LIMIT 1",
        { t: t.id },
    );
    const title =
        p.title === undefined
            ? clip(`${t.account_name}: ${t.title}`, 200)
            : line(p.title, "title", 1, 200);
    const body = [
        `Reported in Slack on ${iso(t.created_at)?.slice(0, 10)}.`,
        "",
        // Names are chosen by the people they belong to, so they go in the fence too.
        fenced(
            `Account: ${t.account_name}\nFrom: ${nameOf(ctx, t.requester_id)}\n\n${clip(plainText(first?.text ?? "", names(ctx)), 8000)}`,
        ),
        "",
        `Ticket: ${ctx.baseUrl}/tickets/${t.id}`,
    ].join("\n");
    if (provider === "github") {
        const repo = setting(ctx, "githubRepo");
        if (!repo) throw badRequest("set the GitHub repository in the settings first");
        return {
            provider,
            target: repo,
            title,
            body,
            request: `POST https://api.github.com/repos/${repo}/issues`,
            tokenConfigured: ctx.secrets.github !== null,
        };
    }
    const team = setting(ctx, "linearTeam");
    if (!team) throw badRequest("set the Linear team in the settings first");
    return {
        provider,
        target: team,
        title,
        body,
        request: "POST https://api.linear.app/graphql (issueCreate)",
        tokenConfigured: ctx.secrets.linear !== null,
    };
}

async function send(
    ctx: Ctx,
    url: string,
    init: RequestInit,
): Promise<{ status: number; data: Record<string, unknown> }> {
    let res: Response;
    try {
        res = await ctx.fetch(url, {
            ...init,
            redirect: "error",
            signal: AbortSignal.timeout(API_TIMEOUT_MS),
        });
    } catch (err) {
        throw new ApiError(
            502,
            `the request failed: ${redact((err as Error).message).slice(0, 200)}`,
        );
    }
    let data: Record<string, unknown> = {};
    try {
        data = (await res.json()) as Record<string, unknown>;
    } catch {
        // Some errors have no JSON body; the status says enough.
    }
    return { status: res.status, data };
}

async function github(ctx: Ctx, token: string, p: IssuePlan) {
    const headers = {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        "content-type": "application/json",
        "user-agent": "owlbox",
    };
    const base = `https://api.github.com/repos/${p.target}`;
    const repo = await send(ctx, base, { method: "GET", headers });
    if (repo.status === 404) throw badRequest(`GitHub can't find ${p.target} with this token`);
    if (repo.status === 401 || repo.status === 403) throw badRequest("GitHub refused GITHUB_TOKEN");
    if (repo.status !== 200) throw new ApiError(502, `GitHub answered ${repo.status}`);
    // Customer messages are private; never put them in an issue anyone can read.
    if (repo.data.private !== true)
        throw badRequest(
            `${p.target} is public; owlbox only creates issues in private repositories`,
        );
    const r = await send(ctx, `${base}/issues`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: p.title, body: p.body }),
    });
    if (r.status === 410) throw badRequest(`issues are turned off in ${p.target}`);
    if (r.status === 401 || r.status === 403)
        throw badRequest("GitHub refused GITHUB_TOKEN (it needs Issues: write on the repository)");
    if (
        r.status !== 201 ||
        typeof r.data.html_url !== "string" ||
        !r.data.html_url.startsWith("https://")
    )
        throw new ApiError(502, `GitHub answered ${r.status}`);
    return { key: `#${r.data.number}`, url: r.data.html_url };
}

async function linear(ctx: Ctx, token: string, p: IssuePlan) {
    const r = await send(ctx, "https://api.linear.app/graphql", {
        method: "POST",
        // Personal API keys go in the header as they are, without "Bearer".
        headers: { authorization: token, "content-type": "application/json" },
        body: JSON.stringify({
            query: "mutation ($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url } } }",
            variables: { input: { teamId: p.target, title: p.title, description: p.body } },
        }),
    });
    if (r.status === 401 || r.status === 403) throw badRequest("Linear refused LINEAR_API_KEY");
    const created = (
        r.data.data as
            | { issueCreate?: { success?: boolean; issue?: Record<string, unknown> } }
            | undefined
    )?.issueCreate;
    if (
        r.status !== 200 ||
        created?.success !== true ||
        typeof created.issue?.url !== "string" ||
        !created.issue.url.startsWith("https://")
    ) {
        const message = (r.data.errors as { message?: string }[] | undefined)?.[0]?.message;
        throw new ApiError(
            502,
            `Linear did not create the issue${message ? `: ${clip(message, 200)}` : ""}`,
        );
    }
    return { key: String(created.issue.identifier ?? created.issue.id), url: created.issue.url };
}

/** Runs before the database transaction: plans the issue, and creates it unless this is a dry run. */
export async function createIssuePre(ctx: Ctx, v: Viewer, p: P, dryRun: boolean) {
    const planned = plan(ctx, p);
    if (dryRun) return { dryRun: true as const, plan: planned };
    const token = planned.provider === "github" ? ctx.secrets.github : ctx.secrets.linear;
    if (token === null)
        throw badRequest(
            `${planned.provider === "github" ? "GITHUB_TOKEN" : "LINEAR_API_KEY"} is not set on the server`,
        );
    if (!v.operator) ctx.limiter.take("issue", String(requireUser(v).id));
    const made =
        planned.provider === "github"
            ? await github(ctx, token, planned)
            : await linear(ctx, token, planned);
    return { dryRun: false as const, plan: planned, ...made };
}

type Pre = Awaited<ReturnType<typeof createIssuePre>>;

export function createIssue(ctx: Ctx, v: Viewer, p: P, pre: Pre) {
    if (pre.dryRun) return { plan: pre.plan };
    const t = visibleTicket(ctx, p.ticket);
    ctx.db.run(
        "INSERT INTO issues (ticket_id, provider, key, url, created_at) VALUES ($t, $p, $k, $u, $now)",
        { t: t.id, p: pre.plan.provider, k: pre.key, u: pre.url, now: ctx.now() },
    );
    audit(ctx, actorOf(v), "ticket.issue_created", t.id, {
        provider: pre.plan.provider,
        key: pre.key,
        url: pre.url,
    });
    return {
        issue: { provider: pre.plan.provider, key: pre.key, url: pre.url, title: pre.plan.title },
    };
}
