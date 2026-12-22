import { describe, expect, it } from "vitest";
import { escapeSlack, plainText, renderMrkdwn } from "../src/slack/mrkdwn.ts";

const names = (id: string) => ({ U0ANA0001: "Ana <b>" })[id] ?? null;

describe("Slack text in the inbox", () => {
    it("shows mentions, channels and links as a reader would see them", () => {
        expect(
            renderMrkdwn("hi <@U0ANA0001> and <@U0NOBODY1>, see <#C0123|general> <!here>", names),
        ).toBe(
            'hi <span class="mention">@Ana &lt;b&gt;</span> and <span class="mention">@U0NOBODY1</span>, see <span class="mention">#general</span> <span class="mention">@here</span>',
        );
        expect(
            renderMrkdwn(
                "<https://a.example/x?y=1&amp;z=2|the docs> <mailto:a@b.example|mail>",
                names,
            ),
        ).toBe(
            '<a href="https://a.example/x?y=1&amp;z=2" rel="noopener noreferrer nofollow">the docs</a> <a href="mailto:a@b.example" rel="noopener noreferrer nofollow">mail</a>',
        );
        expect(renderMrkdwn("<!date^1392734382^{date}|Feb 18, 2014>", names)).toBe("Feb 18, 2014");
    });

    it("links nothing but http, https and mail", () => {
        for (const bad of [
            "<javascript:alert(1)|x>",
            "<JaVaScRiPt:alert(1)>",
            "<data:text/html,hi|x>",
            "<vbscript:x|x>",
            "< https://a.example|x>",
        ]) {
            expect(renderMrkdwn(bad, names), bad).not.toContain("<a ");
        }
        expect(renderMrkdwn('<https://a.example/"onmouseover="x|y>', names)).toBe(
            '<a href="https://a.example/&quot;onmouseover=&quot;x" rel="noopener noreferrer nofollow">y</a>',
        );
    });

    it("formats bold, italics, strike-through, code, quotes and code blocks", () => {
        expect(renderMrkdwn("*bold* _it_ ~gone~ `a<b`", names)).toBe(
            "<strong>bold</strong> <em>it</em> <del>gone</del> <code>a&lt;b</code>",
        );
        expect(renderMrkdwn("&gt; quoted\nplain", names)).toBe(
            "<blockquote>quoted</blockquote>plain",
        );
        // Slack sends a typed "<b>" as "&lt;b&gt;", inside code blocks too.
        expect(renderMrkdwn("```\n&lt;b&gt;not bold&lt;/b&gt; *x*\n```", names)).toBe(
            "<pre><code>&lt;b&gt;not bold&lt;/b&gt; *x*</code></pre>",
        );
        // An unclosed fence is plain text.
        expect(renderMrkdwn("a ``` b", names)).toBe("a ``` b");
        expect(renderMrkdwn("snake_case_name and 2*3*4", names)).toBe("snake_case_name and 2*3*4");
    });

    it("decodes Slack's entities once, and escapes everything for HTML", () => {
        expect(renderMrkdwn("&lt;script&gt; &amp;amp; \"'", names)).toBe(
            "&lt;script&gt; &amp;amp; &quot;&#39;",
        );
        expect(plainText("&lt;b&gt; &amp; <@U0ANA0001> <https://x.example|x>", names)).toBe(
            "<b> & @Ana <b> x (https://x.example)",
        );
    });

    it("escapes text sent back to Slack, so no markup can form", () => {
        expect(escapeSlack("<!channel> & <@U1> <https://e.example|x>")).toBe(
            "&lt;!channel&gt; &amp; &lt;@U1&gt; &lt;https://e.example|x&gt;",
        );
    });
});
