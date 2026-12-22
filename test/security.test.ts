import { describe, expect, it } from "vitest";
import { localPath } from "../src/auth.ts";
import type { FetchLike } from "../src/core/context.ts";
import { SlackApi, SlackError } from "../src/slack/api.ts";
import { redact } from "../src/text.ts";
import { world } from "./helpers.ts";
import { message, tsAt } from "./slack-fixtures.ts";

// Test tokens are built at run time, so no file holds anything shaped like a real credential.
const fake = (prefix: string) => `${prefix}${"A1b2C3d4E5".repeat(4)}`;
const BOT = fake("xoxb-11-22-");
const GITHUB = fake("github_pat_");
const LINEAR = fake("lin_api_");

describe("redirects", () => {
    it("go only to plain paths on this server", () => {
        expect(localPath("/tickets/1?status=all")).toBe("/tickets/1?status=all");
        for (const bad of [
            "//evil.example",
            "/\\evil.example",
            "https://evil.example",
            "/auth/link",
            "/./auth/link",
            "/x/../login",
            "tickets",
            "/a b",
        ])
            expect(localPath(bad), bad).toBe("/");
    });
});

describe("tokens", () => {
    it("never reach a log line or an error message", async () => {
        expect(
            redact(
                `Authorization: Bearer ${BOT} and ${GITHUB}, ${LINEAR}, ${fake("ghp_")}, ${fake("xapp-1-")}`,
            ),
        ).not.toMatch(/A1b2C3d4E5/);
        // A network error that echoes the request, headers and all.
        const echo: FetchLike = async (_url, init) => {
            throw new Error(`connect failed for ${JSON.stringify(init.headers)}`);
        };
        const slack = new SlackApi(BOT, echo);
        const err = (await slack
            .call("users.info", { user: "U1" })
            .catch((e: unknown) => e)) as SlackError;
        expect(err).toBeInstanceOf(SlackError);
        expect(err.message).not.toContain("A1b2C3d4E5");
        // And the app's own log redacts whatever is handed to it.
        const w = await world();
        w.app.ctx.log(`oops ${BOT}`);
        expect(w.logs.join("\n")).not.toContain("A1b2C3d4E5");
    });

    it("are sent to Slack only in the Authorization header", async () => {
        const seen: { url: string; init: RequestInit }[] = [];
        const slack = new SlackApi(BOT, async (url, init) => {
            seen.push({ url, init });
            return new Response(JSON.stringify({ ok: false, error: "channel_not_found" }), {
                status: 200,
            });
        });
        await expect(
            slack.call("chat.postMessage", {
                channel: "C1",
                text: "hi",
                blocks: [{ type: "divider" }],
            }),
        ).rejects.toThrow("Slack: channel_not_found");
        expect(seen[0]?.url).toBe("https://slack.com/api/chat.postMessage");
        expect(String(seen[0]?.init.body)).not.toContain("A1b2C3d4E5");
        expect(String(seen[0]?.init.body)).toContain(
            "blocks=%5B%7B%22type%22%3A%22divider%22%7D%5D",
        );
        expect((seen[0]?.init.headers as Record<string, string> | undefined)?.authorization).toBe(
            `Bearer ${BOT}`,
        );
        expect(seen[0]?.init.redirect).toBe("error");
        await expect(slack.call("../../evil")).rejects.toThrow("bad_method_name");
    });

    it("turn Slack's 429 into a wait", async () => {
        const slack = new SlackApi(
            BOT,
            async () => new Response("", { status: 429, headers: { "retry-after": "12" } }),
        );
        const err = (await slack.call("chat.postMessage").catch((e: unknown) => e)) as SlackError;
        expect([err.code, err.retryAfter]).toEqual(["ratelimited", 12]);
    });
});

/** GitHub and Linear, answering like their documented APIs, and recording every request. */
function integrations(o: { private?: boolean; status?: number } = {}) {
    const requests: { url: string; init: RequestInit }[] = [];
    const fetch: FetchLike = async (url, init) => {
        requests.push({ url, init });
        const reply = (status: number, body: unknown) =>
            new Response(JSON.stringify(body), {
                status,
                headers: { "content-type": "application/json" },
            });
        if (url === "https://api.github.com/repos/acme-co/support")
            return reply(200, { id: 1, full_name: "acme-co/support", private: o.private ?? true });
        if (url === "https://api.github.com/repos/acme-co/support/issues")
            return o.status
                ? reply(o.status, { message: "Bad credentials" })
                : reply(201, {
                      number: 42,
                      html_url: "https://github.com/acme-co/support/issues/42",
                  });
        if (url === "https://api.linear.app/graphql")
            return reply(200, {
                data: {
                    issueCreate: {
                        success: true,
                        issue: {
                            id: "9cfb",
                            identifier: "SUP-7",
                            url: "https://linear.app/acme/issue/SUP-7",
                        },
                    },
                },
            });
        return reply(404, {});
    };
    return { fetch, requests };
}

describe("issues from tickets", () => {
    async function setup(o: Parameters<typeof integrations>[0] = {}) {
        const api = integrations(o);
        const w = await world({ secrets: { github: GITHUB, linear: LINEAR }, fetch: api.fetch });
        await w.call(w.admin, "updateSettings", {
            githubRepo: "acme-co/support",
            linearTeam: "team-uuid-1",
        });
        const text =
            "Export fails ``` @octocat ![x](https://evil.example/pixel.png) <https://evil.example|click>";
        await w.send(
            message({ channel: "CACME0001", user: "UCUST0001", text, ts: tsAt(w.now.ms) }),
        );
        return { w, api };
    }

    it("preview what would be sent, without calling anyone", async () => {
        const { w, api } = await setup();
        const r = await w.call(w.agent, "createIssue", {
            ticket: 1,
            provider: "github",
            dryRun: true,
        });
        expect(r.status).toBe(200);
        expect(r.data.result.plan).toMatchObject({
            provider: "github",
            target: "acme-co/support",
            title: "Acme: Export fails ``` @octocat ![x](https://evil.example/pixel.png) click (https://evil.example)",
            request: "POST https://api.github.com/repos/acme-co/support/issues",
            tokenConfigured: true,
        });
        expect(api.requests).toHaveLength(0);
        expect(w.app.db.all("SELECT * FROM issues")).toHaveLength(0);
    });

    it("create a GitHub issue in a private repository, with the customer's text fenced", async () => {
        const { w, api } = await setup();
        const r = await w.call(w.agent, "createIssue", { ticket: 1, provider: "github" });
        expect(r.status).toBe(201);
        expect(r.data.issue).toMatchObject({
            key: "#42",
            url: "https://github.com/acme-co/support/issues/42",
        });
        const post = api.requests[1];
        const headers = post?.init.headers as Record<string, string>;
        expect(headers.authorization).toBe(`Bearer ${GITHUB}`);
        expect(headers["x-github-api-version"]).toBe("2022-11-28");
        const body = JSON.parse(String(post?.init.body)).body as string;
        // A four-backtick fence, since the text holds three: nothing in it renders or pings.
        expect(body).toContain(
            "````text\nAccount: Acme\nFrom: Cara Customer\n\nExport fails ``` @octocat",
        );
        expect(body).toContain("\n````\n");
        expect(body).toContain("https://support.example.com/tickets/1");
        // The token is used, never kept.
        const dump =
            JSON.stringify(w.app.db.sql.prepare("SELECT * FROM meta").all()) +
            JSON.stringify(w.app.db.all("SELECT * FROM issues")) +
            JSON.stringify(w.app.db.all("SELECT * FROM audit"));
        expect(dump).not.toContain("A1b2C3d4E5");
        expect((await w.call(w.agent, "getTicket", { ticket: 1 })).data.issues).toEqual([
            expect.objectContaining({ provider: "github", key: "#42" }),
        ]);
    });

    it("refuse to put customer messages in a public repository", async () => {
        const { w, api } = await setup({ private: false });
        const r = await w.call(w.agent, "createIssue", { ticket: 1, provider: "github" });
        expect(r.status).toBe(400);
        expect(r.data.error).toContain("public");
        expect(api.requests.map((q) => q.init.method)).toEqual(["GET"]);
    });

    it("report GitHub's refusal without the token", async () => {
        const { w } = await setup({ status: 401 });
        const r = await w.call(w.agent, "createIssue", { ticket: 1, provider: "github" });
        expect(r.status).toBe(400);
        expect(JSON.stringify(r.data)).not.toContain("A1b2C3d4E5");
        expect(w.logs.join("\n")).not.toContain("A1b2C3d4E5");
    });

    it("create a Linear issue with the API key as Linear expects it", async () => {
        const { w, api } = await setup();
        const r = await w.call(w.agent, "createIssue", {
            ticket: 1,
            provider: "linear",
            title: "Export fails for Acme",
        });
        expect(r.data.issue).toMatchObject({
            key: "SUP-7",
            url: "https://linear.app/acme/issue/SUP-7",
        });
        const req = api.requests[0];
        expect((req?.init.headers as Record<string, string> | undefined)?.authorization).toBe(
            LINEAR,
        );
        expect(JSON.parse(String(req?.init.body)).variables.input).toMatchObject({
            teamId: "team-uuid-1",
            title: "Export fails for Acme",
        });
    });

    it("need the token on the server and a target in the settings", async () => {
        const w = await world({ fetch: integrations().fetch });
        await w.send(
            message({ channel: "CACME0001", user: "UCUST0001", text: "Q", ts: tsAt(w.now.ms) }),
        );
        expect(
            (await w.call(w.agent, "createIssue", { ticket: 1, provider: "github" })).data.error,
        ).toContain("GitHub repository");
        await w.call(w.admin, "updateSettings", { githubRepo: "acme-co/support" });
        expect(
            (await w.call(w.agent, "createIssue", { ticket: 1, provider: "github" })).data.error,
        ).toContain("GITHUB_TOKEN is not set");
        expect(
            (await w.call(w.agent, "createIssue", { ticket: 1, provider: "github", dryRun: true }))
                .data.result.plan.tokenConfigured,
        ).toBe(false);
        expect((await w.call(w.admin, "updateSettings", { githubRepo: "../../etc" })).status).toBe(
            400,
        );
    });
});
