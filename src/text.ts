// Helpers for text that other people control: Slack messages, names, account names.

const HTML_ESCAPES: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
};

/** Safe in HTML text and in quoted attributes. */
export function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] as string);
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
// Bidirectional overrides can make a title read differently from what it says.
const BIDI = /[‪-‮⁦-⁩]/g;

/** Text for a multi-line field: no control characters except newlines and tabs, LF endings. */
export function cleanText(text: string): string {
    return text.replace(/\r\n?/g, "\n").replace(CONTROL, "").replace(BIDI, "").trim();
}

/** Text for a one-line field: whitespace runs (including newlines) become one space. */
export function cleanLine(text: string): string {
    return cleanText(text).replace(/\s+/g, " ");
}

/** Strips control characters, so text from Slack can't move the cursor or retitle a terminal. */
export function printable(text: string): string {
    return text
        .replace(/[\n\t]/g, " ")
        .replace(CONTROL, "")
        .replace(BIDI, "");
}

/** Cuts text to `max` characters, marking the cut. */
export function clip(text: string, max: number): string {
    return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * Removes anything that looks like a credential before a line reaches a log: Slack, GitHub and
 * Linear tokens, and bearer headers.
 */
export function redact(text: string): string {
    return text
        .replace(/\bx(?:ox[a-z]|app)-[A-Za-z0-9-]+/g, "[redacted]")
        .replace(/\b(?:gh[pousr]_|github_pat_|lin_api_|ob_)[A-Za-z0-9_]+/g, "[redacted]")
        .replace(/\b(Bearer|Basic)\s+[^\s"',]+/gi, "$1 [redacted]");
}
