// The Slack app every company creates for itself from this manifest
// (https://docs.slack.dev/reference/app-manifest). Socket Mode means Slack never needs to reach
// your server; the redirect URL is only for Sign in with Slack, which runs in people's browsers.

/** Bot scopes, each with the reason owlbox needs it. */
export const SCOPES: Record<string, string> = {
    "channels:history":
        "receive messages in public channels the bot is in (message.channels), and find its own posts before posting again",
    "groups:history": "the same in private channels (message.groups)",
    "reactions:read": "see ✅ ⏳ 👀 reactions that change a ticket's status (reaction_added)",
    "users:read":
        "look up names, teams and guest status with users.info, to tell customers from your staff",
    "channels:read": "read a public channel's name and whether it is shared (conversations.info)",
    "groups:read": "read a private channel's name and whether it is shared (conversations.info)",
    "chat:write": "post ticket cards, late alerts and the digest in your internal channel",
};

/** Bot events, each with the reason owlbox needs it. */
export const EVENTS: Record<string, string> = {
    "message.channels": "new messages, replies, edits and deletions in public channels",
    "message.groups": "the same in private channels",
    reaction_added: "status changes by emoji",
};

export function manifest(baseUrl: string, name = "owlbox") {
    return {
        display_information: {
            name,
            description:
                "Questions from customers in shared channels become tickets with an owner and a clock.",
            background_color: "#1f3a35",
        },
        features: { bot_user: { display_name: name, always_online: true } },
        oauth_config: {
            // Slack accepts only HTTPS redirect URLs; without one, Sign in with Slack stays off.
            ...(baseUrl.startsWith("https://")
                ? { redirect_urls: [`${baseUrl}/auth/slack/callback`] }
                : {}),
            scopes: { bot: Object.keys(SCOPES) },
        },
        settings: {
            event_subscriptions: { bot_events: Object.keys(EVENTS) },
            interactivity: { is_enabled: true },
            org_deploy_enabled: false,
            socket_mode_enabled: true,
            token_rotation_enabled: false,
        },
    };
}
