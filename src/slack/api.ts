import { redact } from "../text.ts";

export type Answer = Record<string, unknown>;

/** Slack's Web API as the rest of owlbox sees it. Tests use a fake with recorded answers. */
export interface SlackClient {
    call(method: string, args?: Record<string, unknown>): Promise<Answer>;
}

/** A failed call: Slack's error code (such as channel_not_found), never the request. */
export class SlackError extends Error {
    readonly code: string;
    readonly retryAfter: number | null;

    constructor(code: string, retryAfter: number | null = null) {
        super(`Slack: ${code}`);
        this.code = code;
        this.retryAfter = retryAfter;
    }
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Calls https://slack.com/api/<method> with a token. Arguments go form-encoded (objects as JSON
 * strings), which every Web API method accepts. The token is only ever sent in the
 * Authorization header; errors carry Slack's error code and nothing from the request.
 */
export class SlackApi implements SlackClient {
    private readonly token: string;
    private readonly fetch: FetchLike;

    constructor(token: string, fetchFn: FetchLike = fetch) {
        this.token = token;
        this.fetch = fetchFn;
    }

    async call(method: string, args: Record<string, unknown> = {}): Promise<Answer> {
        if (!/^[a-z]+(?:\.[a-zA-Z]+)+$/.test(method)) throw new SlackError("bad_method_name");
        const body = new URLSearchParams();
        for (const [k, v] of Object.entries(args)) {
            if (v !== undefined && v !== null)
                body.set(k, typeof v === "string" ? v : JSON.stringify(v));
        }
        let res: Response;
        try {
            res = await this.fetch(`https://slack.com/api/${method}`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${this.token}`,
                    "content-type": "application/x-www-form-urlencoded; charset=utf-8",
                },
                body: body.toString(),
                redirect: "error",
                signal: AbortSignal.timeout(15_000),
            });
        } catch (err) {
            throw new SlackError(
                `request failed (${redact((err as Error).message).slice(0, 200)})`,
            );
        }
        if (res.status === 429) {
            const wait = Number(res.headers.get("retry-after"));
            throw new SlackError("ratelimited", Number.isFinite(wait) && wait > 0 ? wait : 30);
        }
        if (!res.ok) throw new SlackError(`http_${res.status}`);
        let data: Answer;
        try {
            data = (await res.json()) as Answer;
        } catch {
            throw new SlackError("invalid_json");
        }
        if (data.ok !== true)
            throw new SlackError(String(data.error ?? "unknown_error").slice(0, 100));
        return data;
    }
}
