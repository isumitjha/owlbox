import { escapeHtml } from "../text.ts";

// Slack sends message text with &, < and > escaped as entities, and marks mentions, channels
// and links as <...> tokens (https://docs.slack.dev/messaging/formatting-message-text).
// Everything here treats that text as hostile: it becomes HTML only through escapeHtml, and
// becomes Slack text again only through escapeSlack.

/** Looks up a display name for a Slack user ID; null when unknown. */
export type Names = (userId: string) => string | null;

const unescapeSlack = (text: string) =>
    text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Text safe to put into a Slack message: no mentions, links or channel names can form. */
export function escapeSlack(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const SAFE_URL = /^(?:https?:\/\/|mailto:)[^\s]+$/i;

type Token =
    | { kind: "text"; text: string }
    | { kind: "mention"; text: string }
    | { kind: "link"; url: string; text: string };

/** One <...> token, as what a reader should see. */
function token(body: string, names: Names): Token {
    const bar = body.indexOf("|");
    const target = unescapeSlack(bar === -1 ? body : body.slice(0, bar));
    const label = bar === -1 ? null : unescapeSlack(body.slice(bar + 1));
    if (target.startsWith("@")) {
        const id = target.slice(1);
        return { kind: "mention", text: `@${names(id) ?? label ?? id}` };
    }
    if (target.startsWith("#")) return { kind: "mention", text: `#${label ?? target.slice(1)}` };
    if (target.startsWith("!")) {
        const word = target.slice(1).split("^")[0] as string;
        if (["here", "channel", "everyone"].includes(word))
            return { kind: "mention", text: `@${word}` };
        return { kind: "text", text: label ?? "" };
    }
    if (SAFE_URL.test(target)) return { kind: "link", url: target, text: label ?? target };
    return { kind: "text", text: label ?? target };
}

function tokens(text: string, names: Names): Token[] {
    const out: Token[] = [];
    const re = /<([^<>\n]{1,2000})>/g;
    let last = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
        if (m.index > last)
            out.push({ kind: "text", text: unescapeSlack(text.slice(last, m.index)) });
        out.push(token(m[1] as string, names));
        last = m.index + m[0].length;
    }
    if (last < text.length) out.push({ kind: "text", text: unescapeSlack(text.slice(last)) });
    return out;
}

/** Plain text for titles, CSV files and alerts: mentions become names, links their labels. */
export function plainText(text: string, names: Names): string {
    return tokens(text, names)
        .map((t) => (t.kind === "link" && t.text !== t.url ? `${t.text} (${t.url})` : t.text))
        .join("");
}

/** Bold, italic, strike-through and inline code, on text that is already escaped. */
function inline(escaped: string): string {
    return escaped
        .replace(/`([^`\n]+)`/g, "<code>$1</code>")
        .replace(/(^|[\s(>])\*(?=\S)([^*\n]*?\S)\*(?=$|[\s).,:;!?<])/g, "$1<strong>$2</strong>")
        .replace(/(^|[\s(>])_(?=\S)([^_\n]*?\S)_(?=$|[\s).,:;!?<])/g, "$1<em>$2</em>")
        .replace(/(^|[\s(>])~(?=\S)([^~\n]*?\S)~(?=$|[\s).,:;!?<])/g, "$1<del>$2</del>");
}

function renderLine(line: string, names: Names): string {
    return tokens(line, names)
        .map((t) => {
            if (t.kind === "mention") return `<span class="mention">${escapeHtml(t.text)}</span>`;
            if (t.kind === "link")
                return `<a href="${escapeHtml(t.url)}" rel="noopener noreferrer nofollow">${escapeHtml(t.text)}</a>`;
            return inline(escapeHtml(t.text));
        })
        .join("");
}

/** Slack message text as HTML that can't run anything or link anywhere but http(s) and mail. */
export function renderMrkdwn(text: string, names: Names): string {
    const out: string[] = [];
    const parts = text.split("```");
    for (const [i, part] of parts.entries()) {
        // Odd parts are inside ``` fences, unless the last fence is never closed.
        if (i % 2 === 1 && i < parts.length - 1) {
            const code = tokens(part.replace(/^\n|\n$/g, ""), names)
                .map((t) => t.text)
                .join("");
            out.push(`<pre><code>${escapeHtml(code)}</code></pre>`);
            continue;
        }
        const text = i % 2 === 1 ? `\`\`\`${part}` : part;
        const lines: string[] = [];
        let quote: string[] = [];
        const flush = () => {
            if (quote.length > 0) lines.push(`<blockquote>${quote.join("<br>")}</blockquote>`);
            quote = [];
        };
        for (const line of text.split("\n")) {
            const q = /^&gt;\s?(.*)$/.exec(line);
            if (q) {
                quote.push(renderLine(q[1] as string, names));
                continue;
            }
            flush();
            lines.push(renderLine(line, names));
        }
        flush();
        out.push(
            lines
                .join("<br>")
                .replace(/<br>(<blockquote>)/g, "$1")
                .replace(/(<\/blockquote>)<br>/g, "$1"),
        );
    }
    return out.join("");
}
