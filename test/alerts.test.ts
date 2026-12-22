import { describe, expect, it } from "vitest";
import { digestIfDue, sweep } from "../src/core/alerts.ts";
import { deliver } from "../src/slack/outbox.ts";
import { OPERATOR, tickets, world } from "./helpers.ts";
import { deleted, message, tsAt } from "./slack-fixtures.ts";

const ACME = "CACME0001";
const MIN = 60_000;

describe("response clocks", () => {
    it("send one alert per missed target, however often the sweep runs", async () => {
        const w = await world();
        await w.send(
            message({ channel: ACME, user: "UCUST0001", text: "Down!", ts: tsAt(w.now.ms) }),
        );
        const t = tickets(w)[0];
        expect(t.first_response_due).toBe(Math.floor(w.now.ms / 1000) * 1000 + 60 * MIN);
        w.now.ms += 59 * MIN;
        expect(sweep(w.app.ctx)).toEqual({ first: 0, resolution: 0 });
        w.now.ms += 2 * MIN;
        expect(sweep(w.app.ctx)).toEqual({ first: 1, resolution: 0 });
        expect(sweep(w.app.ctx)).toEqual({ first: 0, resolution: 0 });
        w.now.ms += 8 * 60 * MIN;
        expect(sweep(w.app.ctx)).toEqual({ first: 0, resolution: 1 });
        for (let i = 0; i < 5; i++) sweep(w.app.ctx);
        const alerts = w.outbox().filter((m) => m.kind === "alert");
        expect(alerts.map((a) => [a.channel, a.ticket_id, a.text])).toEqual([
            ["CALERT001", 1, ""],
            ["CALERT001", 1, ""],
        ]);
        await deliver(w.app.ctx);
        const posted = w.slack.sent("chat.postMessage").map((a) => String(a.text));
        expect(
            posted.filter((t) => t.startsWith(":rotating_light:")).map((t) => t.split("\n")[0]),
        ).toEqual([
            `:rotating_light: *First response is late* on <https://support.example.com/tickets/1|ticket #1> from *Acme*`,
            `:rotating_light: *Resolution is late* on <https://support.example.com/tickets/1|ticket #1> from *Acme*`,
        ]);
        expect(
            (await w.call(w.agent, "listTickets", { breached: true })).data.tickets,
        ).toHaveLength(1);
        expect(
            (await w.call(w.agent, "listTickets", { account: w.beta, breached: true })).data
                .tickets,
        ).toHaveLength(0);
    });

    it("record a late first reply without alerting about it", async () => {
        const w = await world();
        const root = tsAt(w.now.ms);
        await w.send(message({ channel: ACME, user: "UCUST0001", text: "Q", ts: root }));
        w.now.ms += 90 * MIN;
        await w.send(
            message({
                channel: ACME,
                user: "UAGENT001",
                text: "Sorry!",
                ts: tsAt(w.now.ms),
                thread: root,
            }),
        );
        expect(sweep(w.app.ctx).first).toBe(0);
        const t = (await w.call(w.agent, "getTicket", { ticket: 1 })).data.ticket;
        expect(t.firstResponse.breached).toBe(true);
        expect(w.outbox().filter((m) => m.kind === "alert")).toHaveLength(0);
    });

    it("pause the resolution clock while pending, in business time", async () => {
        const w = await world();
        await w.call(OPERATOR, "updateAccount", {
            account: w.acme,
            hours: "Mon-Fri 09:00-17:00 Europe/Berlin",
            resolutionMinutes: 240,
        });
        // Wednesday 10:00 Berlin: due at 14:00.
        const root = tsAt(w.now.ms);
        await w.send(message({ channel: ACME, user: "UCUST0001", text: "Q", ts: root }));
        expect(new Date(tickets(w)[0].resolution_due).toISOString()).toBe(
            "2026-06-10T12:00:00.000Z",
        );
        // Pending at 11:00 with three business hours left; back at 16:00 when the customer replies.
        w.now.ms += 60 * MIN;
        await w.call(w.agent, "updateTicket", { ticket: 1, status: "pending" });
        expect(tickets(w)[0]).toMatchObject({ resolution_due: null, resolution_left: 180 * MIN });
        w.now.ms += 5 * 60 * MIN;
        expect(sweep(w.app.ctx).resolution).toBe(0);
        await w.send(
            message({
                channel: ACME,
                user: "UCUST0001",
                text: "Here are the logs",
                ts: tsAt(w.now.ms),
                thread: root,
            }),
        );
        // One hour left today, two from 09:00 tomorrow: Thursday 11:00 Berlin.
        expect(tickets(w)[0].status).toBe("open");
        expect(new Date(tickets(w)[0].resolution_due).toISOString()).toBe(
            "2026-06-11T09:00:00.000Z",
        );
        const shown = (await w.call(w.agent, "getTicket", { ticket: 1 })).data.ticket;
        expect(shown.resolution).toMatchObject({ breached: false, pausedWithMinutesLeft: null });
    });

    it("skip the account's holidays", async () => {
        const w = await world();
        await w.call(OPERATOR, "updateAccount", {
            account: w.acme,
            hours: "Mon-Fri 09:00-17:00 Europe/Berlin",
            holidays: "2026-06-11",
            resolutionMinutes: 480,
        });
        // Wednesday 10:00 Berlin: seven hours today and, with Thursday off, the eighth on Friday.
        await w.send(message({ channel: ACME, user: "UCUST0001", text: "Q", ts: tsAt(w.now.ms) }));
        expect(new Date(tickets(w)[0].resolution_due).toISOString()).toBe(
            "2026-06-12T08:00:00.000Z",
        );
    });

    it("stop the first-response clock when a ticket is solved without a reply", async () => {
        const w = await world();
        await w.send(
            message({
                channel: ACME,
                user: "UCUST0001",
                text: "nvm, found it",
                ts: tsAt(w.now.ms),
            }),
        );
        await w.call(w.agent, "updateTicket", { ticket: 1, status: "solved" });
        w.now.ms += 3 * 60 * MIN;
        expect(sweep(w.app.ctx)).toEqual({ first: 0, resolution: 0 });
    });
});

describe("holidays", () => {
    it("are dates, kept sorted, and need business hours", async () => {
        const w = await world();
        const set = (params: Record<string, unknown>) =>
            w.call(w.admin, "updateAccount", { account: w.acme, ...params });
        const r = await set({
            hours: "Mon-Fri 09:00-17:00 Europe/Berlin",
            holidays: "2026-12-26, 2026-12-25 2026-12-25",
        });
        expect(r.data.account.holidays).toEqual(["2026-12-25", "2026-12-26"]);
        expect((await set({ holidays: "2026-13-01" })).status).toBe(400);
        const always = await set({ hours: "24/7" });
        expect(always.status).toBe(400);
        expect(always.data.error).toBe("holidays need business hours: a 24/7 clock never stops");
        const gamma = { name: "Gamma", holidays: "2026-12-25" };
        expect((await w.call(w.admin, "createAccount", gamma)).status).toBe(400);
        expect((await set({ hours: "24/7", holidays: "" })).data.account).toMatchObject({
            hours: "24/7",
            holidays: [],
        });
    });
});

describe("targets that business hours can't hold", () => {
    it("are refused, and never cost a ticket", async () => {
        const w = await world();
        const berlin = "Mon-Fri 09:00-17:00 Europe/Berlin";
        const year = await w.call(w.admin, "updateAccount", {
            account: w.acme,
            resolutionMinutes: 525600,
            hours: berlin,
        });
        expect(year.status).toBe(400);
        expect(year.data.error).toContain(
            "resolutionMinutes is longer than a year of these business hours",
        );
        const tiny = { name: "Tiny", firstResponseMinutes: 4000, hours: "Sat 10:00-11:00 UTC" };
        expect((await w.call(w.admin, "createAccount", tiny)).status).toBe(400);
        expect(
            (await w.call(w.admin, "createAccount", { ...tiny, firstResponseMinutes: 3000 }))
                .status,
        ).toBe(201);
        // New hours are checked against the targets the account already has.
        expect(
            (await w.call(w.admin, "updateAccount", { account: w.acme, resolutionMinutes: 4000 }))
                .status,
        ).toBe(200);
        expect(
            (
                await w.call(w.admin, "updateAccount", {
                    account: w.acme,
                    hours: "Sat 10:00-11:00 UTC",
                })
            ).status,
        ).toBe(400);
        // Should such a target reach the database anyway, the question still becomes a ticket.
        w.app.db.run("UPDATE accounts SET resolution_minutes = 525600, hours = $h WHERE id = $id", {
            h: berlin,
            id: w.acme,
        });
        expect(
            await w.send(
                message({ channel: ACME, user: "UCUST0001", text: "Q", ts: tsAt(w.now.ms) }),
            ),
        ).toBe("ticket");
        expect(tickets(w)[0]).toMatchObject({ resolution_due: null });
        expect(tickets(w)[0].first_response_due).not.toBeNull();
        const activity = (await w.call(w.agent, "getTicket", { ticket: 1 })).data.activity;
        expect(activity.map((a: { action: string }) => a.action)).toContain("ticket.clock_failed");
        expect(w.logs.join("\n")).toContain("does not fit the account's business hours");
    });
});

describe("messages to Slack", () => {
    it("post cards and alerts only to the internal channel, quietly", async () => {
        const w = await world();
        await w.send(message({ channel: ACME, user: "UCUST0001", text: "Q", ts: tsAt(w.now.ms) }));
        expect(await deliver(w.app.ctx)).toBe(1);
        const [card] = w.slack.sent("chat.postMessage");
        expect(card).toMatchObject({
            channel: "CALERT001",
            link_names: false,
            unfurl_links: false,
            unfurl_media: false,
        });
        expect(JSON.stringify(card?.blocks)).toContain('"action_id":"ticket.take"');
        expect(tickets(w)[0].card_ts).toBeTruthy();
        // Later changes update the same card.
        await w.call(w.agent, "updateTicket", { ticket: 1, status: "pending", assignee: "me" });
        await deliver(w.app.ctx);
        expect(w.slack.sent("chat.update")).toHaveLength(1);
        expect(JSON.stringify(w.slack.sent("chat.update")[0])).toContain("assigned to Abe Agent");
        // Nothing was ever posted in a customer channel.
        expect(
            w.slack.calls
                .filter((c) => c.method.startsWith("chat."))
                .every((c) => c.args.channel === "CALERT001"),
        ).toBe(true);
    });

    it("never let customer text mention anyone or link anywhere", async () => {
        const w = await world();
        // How Slack encodes a customer typing "@channel", a link with a label, and literal "<b>".
        const text =
            "<!channel> <!here> <@UADMIN001> urgent &lt;https://evil.example|click&gt; <https://evil.example/x|totally safe> &lt;b&gt;";
        await w.send(message({ channel: ACME, user: "UCUST0001", text, ts: tsAt(w.now.ms) }));
        w.now.ms += 61 * MIN;
        sweep(w.app.ctx);
        await deliver(w.app.ctx);
        const posted = w.slack.calls
            .filter((c) => c.method === "chat.postMessage")
            .map((c) => JSON.stringify(c.args));
        expect(posted).toHaveLength(2);
        // Block text is verbatim, so Slack does not parse "@here" or group handles into pings.
        const card = w.slack.sent("chat.postMessage").find((a) => a.blocks) as {
            blocks: { text?: { verbatim?: boolean } }[];
        };
        expect(card.blocks[0]?.text?.verbatim).toBe(true);
        // Once posted, the outbox keeps no customer text.
        expect(w.outbox().every((m) => m.sent_at !== null && m.text === "")).toBe(true);
        for (const p of posted) {
            expect(p).not.toMatch(/<!(channel|here|everyone)/);
            expect(p).not.toContain("<@UADMIN001>");
            expect(p).not.toContain("<https://evil");
            expect(p).toContain("&lt;https://evil.example|click&gt;");
        }
    });

    it("keep no customer text waiting in the outbox, and write alerts when they are sent", async () => {
        const w = await world();
        const root = tsAt(w.now.ms);
        await w.send(
            message({ channel: ACME, user: "UCUST0001", text: "my password is hunter2", ts: root }),
        );
        w.now.ms += 61 * MIN;
        sweep(w.app.ctx);
        const stored = () => JSON.stringify(w.app.db.all("SELECT * FROM outbox"));
        expect(stored()).not.toContain("hunter2");
        w.slack.fail.set("chat.postMessage", "internal_error");
        await deliver(w.app.ctx);
        expect(stored()).not.toContain("hunter2");
        // The customer deletes the message before Slack takes the alert.
        await w.send(deleted({ channel: ACME, ts: root }));
        w.slack.fail.clear();
        w.now.ms += 10 * MIN;
        await deliver(w.app.ctx);
        const posted = JSON.stringify(w.slack.history.get("CALERT001"));
        expect(posted).toContain("(message deleted)");
        expect(posted).not.toContain("hunter2");
        expect(stored()).not.toContain("hunter2");
    });

    it("look for a post Slack made but whose answer was lost, before posting again", async () => {
        const w = await world();
        await w.send(message({ channel: ACME, user: "UCUST0001", text: "Q", ts: tsAt(w.now.ms) }));
        // The card is posted, but the answer never comes back.
        w.slack.loseAnswer.add("chat.postMessage");
        expect(await deliver(w.app.ctx)).toBe(0);
        w.now.ms += 61 * MIN;
        sweep(w.app.ctx);
        // The alert too.
        w.slack.loseAnswer.add("chat.postMessage");
        await deliver(w.app.ctx);
        w.now.ms += 10 * MIN;
        await deliver(w.app.ctx);
        const channel = w.slack.history.get("CALERT001") ?? [];
        expect(channel.filter((m) => String(m.text).startsWith("Ticket #1"))).toHaveLength(1);
        expect(channel.filter((m) => String(m.text).startsWith(":rotating_light:"))).toHaveLength(
            1,
        );
        // owlbox found the card it had posted, and updates that one.
        expect(tickets(w)[0].card_ts).toBe(channel[0]?.ts);
        expect(w.outbox().every((m) => m.sent_at !== null)).toBe(true);
    });

    it("refuse an alert channel that is shared with a customer, now or later", async () => {
        const w = await world();
        const r = await w.call(w.admin, "updateSettings", { alertChannel: "CACME0001" });
        expect(r.status).toBe(400);
        w.slack.channels.set("CSHARED01", {
            name: "partners",
            is_ext_shared: true,
            is_shared: true,
            is_member: true,
        });
        expect(
            (await w.call(w.admin, "updateSettings", { alertChannel: "CSHARED01" })).status,
        ).toBe(400);
        expect((await w.call(w.admin, "getSettings")).data.alertChannel).toBe("CALERT001");
        // A customer channel that is not shared (customers as guests) can't be the alert channel,
        // and the alert channel can't become a customer channel.
        w.slack.channels.set("CGUESTS01", {
            name: "acme-guests",
            is_ext_shared: false,
            is_member: true,
        });
        expect(
            (await w.call(w.admin, "addChannel", { channel: "CGUESTS01", account: w.acme })).status,
        ).toBe(201);
        const overlap = await w.call(w.admin, "updateSettings", { alertChannel: "CGUESTS01" });
        expect([overlap.status, overlap.data.error]).toEqual([
            400,
            "this is a customer channel; alerts must go to an internal channel",
        ]);
        const reverse = await w.call(w.admin, "addChannel", {
            channel: "CALERT001",
            account: w.acme,
        });
        expect(reverse.status).toBe(400);
        expect(reverse.data.error).toContain("internal alert channel");
        // The alert channel becomes shared after it was chosen: owlbox stops posting there.
        w.slack.channels.set("CALERT001", {
            name: "support-alerts",
            is_ext_shared: true,
            is_member: true,
        });
        await w.send(message({ channel: ACME, user: "UCUST0001", text: "Q", ts: tsAt(w.now.ms) }));
        expect(await deliver(w.app.ctx)).toBe(0);
        expect(w.slack.sent("chat.postMessage")).toHaveLength(0);
        expect((await w.call(w.admin, "getSettings")).data.failedMessages).toBe(1);
        expect(w.logs.join("\n")).toContain("refused to post in CALERT001");
    });

    it("retry failed posts later, and respect Slack's rate limits", async () => {
        const w = await world();
        await w.send(message({ channel: ACME, user: "UCUST0001", text: "Q", ts: tsAt(w.now.ms) }));
        w.slack.fail.set("chat.postMessage", "ratelimited");
        expect(await deliver(w.app.ctx)).toBe(0);
        w.slack.fail.clear();
        expect(await deliver(w.app.ctx)).toBe(0); // waits the 30 seconds Slack asked for
        w.now.ms += 31_000;
        expect(await deliver(w.app.ctx)).toBe(1);
    });

    it("post the digest once a day at its time", async () => {
        const w = await world();
        await w.call(w.admin, "updateSettings", { digestTime: "09:00", timeZone: "Europe/Berlin" });
        await w.send(
            message({ channel: ACME, user: "UCUST0001", text: "Old question", ts: tsAt(w.now.ms) }),
        );
        // 10:00 in Berlin: past 09:00 and not sent today yet.
        expect(digestIfDue(w.app.ctx)).toBe(true);
        expect(digestIfDue(w.app.ctx)).toBe(false);
        w.now.ms += 20 * 60 * MIN; // 06:00 the next day
        expect(digestIfDue(w.app.ctx)).toBe(false);
        w.now.ms += 3 * 60 * MIN; // 09:00
        expect(digestIfDue(w.app.ctx)).toBe(true);
        expect(w.outbox().filter((m) => m.kind === "digest")).toHaveLength(2);
        await deliver(w.app.ctx);
        const digest = String(w.slack.sent("chat.postMessage").at(-1)?.text);
        expect(digest).toMatch(/^\*owlbox daily digest\*/);
        expect(digest).toContain("Yesterday: 1 new, 0 solved");
        expect(digest).toContain("• Acme: 1 open, 0 pending");
        const dry = await w.call(w.admin, "sendDigest", { dryRun: true });
        expect(dry.data.result.text).toContain("Open: *1*");
        expect(w.outbox().filter((m) => m.kind === "digest")).toHaveLength(2);
    });
});
