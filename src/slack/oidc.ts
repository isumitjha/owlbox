import type { FetchLike } from "../core/context.ts";
import { redact } from "../text.ts";

// Sign in with Slack (https://docs.slack.dev/authentication/sign-in-with-slack), the OpenID
// Connect code flow. The ID token comes straight from Slack's token endpoint over TLS, so its
// claims are checked but its signature is not (OpenID Connect Core 1.0, section 3.1.3.7, step 6).

export const AUTHORIZE_URL = "https://slack.com/openid/connect/authorize";
export const TOKEN_URL = "https://slack.com/api/openid.connect.token";

export class OidcError extends Error {}

export function authorizeUrl(o: {
    clientId: string;
    redirectUri: string;
    state: string;
    nonce: string;
    team: string | null;
}): string {
    const url = new URL(AUTHORIZE_URL);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "openid profile email");
    url.searchParams.set("client_id", o.clientId);
    url.searchParams.set("state", o.state);
    url.searchParams.set("nonce", o.nonce);
    url.searchParams.set("redirect_uri", o.redirectUri);
    if (o.team) url.searchParams.set("team", o.team);
    return url.toString();
}

export interface Identity {
    userId: string;
    teamId: string;
    name: string | null;
}

function claimsOf(idToken: string): Record<string, unknown> {
    const part = idToken.split(".")[1];
    if (part === undefined || idToken.length > 8192) throw new OidcError("malformed ID token");
    try {
        const value: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
        if (typeof value === "object" && value !== null) return value as Record<string, unknown>;
    } catch {
        // falls through to the error below
    }
    throw new OidcError("malformed ID token");
}

/** Checks the claims Slack signed for this sign-in: issuer, audience, expiry and our nonce. */
export function checkClaims(
    claims: Record<string, unknown>,
    o: { clientId: string; nonce: string; now: number },
): Identity {
    const aud = claims.aud;
    if (claims.iss !== "https://slack.com") throw new OidcError("the token is not from Slack");
    if (!(aud === o.clientId || (Array.isArray(aud) && aud.includes(o.clientId))))
        throw new OidcError("the token is for another app");
    if (typeof claims.exp !== "number" || claims.exp * 1000 <= o.now)
        throw new OidcError("the token has expired");
    if (typeof claims.nonce !== "string" || claims.nonce !== o.nonce)
        throw new OidcError("the sign-in does not match this browser");
    const userId = claims["https://slack.com/user_id"];
    const teamId = claims["https://slack.com/team_id"];
    if (typeof userId !== "string" || typeof teamId !== "string")
        throw new OidcError("the token names no Slack member");
    return { userId, teamId, name: typeof claims.name === "string" ? claims.name : null };
}

/** Swaps the code from Slack's redirect for the signed-in member's identity. */
export async function finishSignIn(
    fetchFn: FetchLike,
    o: {
        clientId: string;
        clientSecret: string;
        code: string;
        redirectUri: string;
        nonce: string;
        now: number;
    },
): Promise<Identity> {
    let res: Response;
    try {
        res = await fetchFn(TOKEN_URL, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                client_id: o.clientId,
                client_secret: o.clientSecret,
                code: o.code,
                redirect_uri: o.redirectUri,
                grant_type: "authorization_code",
            }).toString(),
            redirect: "error",
            signal: AbortSignal.timeout(15_000),
        });
    } catch (err) {
        throw new OidcError(
            `Slack could not be reached (${redact((err as Error).message).slice(0, 120)})`,
        );
    }
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (data.ok !== true || typeof data.id_token !== "string")
        throw new OidcError(
            `Slack refused the sign-in (${String(data.error ?? res.status).slice(0, 60)})`,
        );
    return checkClaims(claimsOf(data.id_token), o);
}
