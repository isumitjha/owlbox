import { describe, expect, it } from "vitest";
import { OPERATOR, tickets, world } from "./helpers.ts";
import { button, deleted, edited, message, reaction, tsAt } from "./slack-fixtures.ts";

const ACME = "CACME0001";
const BETA = "CBETA0001";

describe("tickets from Slack messages", () => {
    it("are made only from customers' new top-level messages in customer channels", async () => {
        const w = await world();
        const at = w.now.ms;
        expect(
            await w.send(
                message({
                    channel: ACME,
                    user: "UCUST0001",
                    text: "Login is broken",
                    ts: tsAt(at, 1),
                }),
            ),
        ).toBe("ticket");
        // Your own people, guests aside, never open tickets.
        expect(
            await w.send(
                message({
                    channel: ACME,
                    user: "USTAFF001",
                    text: "FYI: deploy at 5",
                    ts: tsAt(at, 2),
                }),
            ),
        ).toBe("ignored");
        // Bots and apps (owlbox included) and channel notices are never tickets.
        expect(
            await w.send(
                message({
                    channel: ACME,
                    user: "UBOT00001",
                    text: "beep",
                    ts: tsAt(at, 3),
                    extra: { bot_id: "B0OWLBOX1" },
                }),
            ),
        ).toBe("ignored");
        expect(
            await w.send(
                message({
                    channel: ACME,
                    user: "UCUST0002",
                    text: "joined",
                    ts: tsAt(at, 4),
                    subtype: "channel_join",
                }),
            ),
        ).toBe("ignored");
        // A channel nobody marked as a customer channel.
        expect(
            await w.send(
                message({ channel: "COTHER001", user: "UCUST0001", text: "hi", ts: tsAt(at, 5) }),
            ),
        ).toBe("ignored");
        // A guest in your own workspace is a customer.
        expect(
            await w.send(
                message({
                    channel: BETA,
                    user: "UGUEST001",
                    text: "Invoice question",
                    ts: tsAt(at, 6),
                }),
            ),
        ).toBe("ticket");
        const all = tickets(w);
        expect(all.map((t) => [t.channel_id, t.requester_id, t.title, t.account_id])).toEqual([
            [ACME, "UCUST0001", "Login is broken", w.acme],
            [BETA, "UGUEST001", "Invoice question", w.beta],
        ]);
        // Customer text in the title comes through plain text, not Slack markup.
        await w.send(
            message({
                channel: ACME,
                user: "UCUST0002",
                text: "<@UAGENT001> can you help &amp; check <https://x.example|this>?",
                ts: tsAt(at, 7),
            }),
        );
        expect(tickets(w)[2].title).toBe(
            "@Abe Agent can you help & check this (https://x.example)?",
        );
    });

    it("decide who is a customer by the author's team, not the installation's", async () => {
        const w = await world();
        // `team` is the installing workspace in every event; only user_team names the author's.
        const env = message({ channel: ACME, user: "UCUST0001", text: "Q", ts: tsAt(w.now.ms) });
        expect((env.payload.event as Record<string, unknown>).team).toBe("THOME0001");
        expect(await w.send(env)).toBe("ticket");
    });

    it("count someone Slack can't describe as a customer, so no question is dropped", async () => {
        const w = await world();
        w.slack.fail.set("users.info", "ratelimited");
        // A guest's user_team is your own team; only users.info says they are a guest.
        expect(
            await w.send(
                message({ channel: ACME, user: "UGUEST001", text: "Help?", ts: tsAt(w.now.ms) }),
            ),
        ).toBe("ticket");
        // Nor can such a person change a ticket's status.
        expect(
            await w.send(
                reaction({
                    channel: ACME,
                    ts: tsAt(w.now.ms),
                    user: "UGUEST001",
                    reaction: "white_check_mark",
                }),
            ),
        ).toBe("ignored");
    });

    it("treat members of your Enterprise organisation's other workspaces as staff", async () => {
        const w = await world();
        w.app.db.setMeta("enterprise_id", "E0HOME001");
        const { MEMBERS } = await import("./slack-fixtures.ts");
        MEMBERS.USIBLING1 = [
            "TSIBLING1",
            "Sib Ling",
            { enterprise_user: { enterprise_id: "E0HOME001", teams: ["TSIBLING1"] } },
        ];
        try {
            expect(
                await w.send(
                    message({
                        channel: ACME,
                        user: "USIBLING1",
                        text: "internal note",
                        ts: tsAt(w.now.ms),
                    }),
                ),
            ).toBe("ignored");
        } finally {
            delete MEMBERS.USIBLING1;
        }
    });

    it("attach thread replies to their ticket, in the same channel only", async () => {
        const w = await world();
        const root = tsAt(w.now.ms, 1);
        await w.send(message({ channel: ACME, user: "UCUST0001", text: "Q", ts: root }));
        w.now.ms += 600_000;
        expect(
            await w.send(
                message({
                    channel: ACME,
                    user: "UAGENT001",
                    text: "Looking",
                    ts: tsAt(w.now.ms, 2),
                    thread: root,
                }),
            ),
        ).toBe("reply");
        expect(
            await w.send(
                message({
                    channel: ACME,
                    user: "UCUST0002",
                    text: "Same here",
                    ts: tsAt(w.now.ms, 3),
                    thread: root,
                }),
            ),
        ).toBe("reply");
        // The same thread timestamp in another customer's channel is not this ticket.
        expect(
            await w.send(
                message({
                    channel: BETA,
                    user: "UBETA0001",
                    text: "?",
                    ts: tsAt(w.now.ms, 4),
                    thread: root,
                }),
            ),
        ).toBe("ignored");
        // Replies under a message that is not a ticket.
        expect(
            await w.send(
                message({
                    channel: ACME,
                    user: "UCUST0001",
                    text: "x",
                    ts: tsAt(w.now.ms, 5),
                    thread: tsAt(w.now.ms, 99),
                }),
            ),
        ).toBe("ignored");
        // A reply also sent to the channel is still a reply, not a new ticket.
        expect(
            await w.send(
                message({
                    channel: ACME,
                    user: "UCUST0001",
                    text: "bump",
                    ts: tsAt(w.now.ms, 6),
                    thread: root,
                    subtype: "thread_broadcast",
                }),
            ),
        ).toBe("reply");
        const d = (await w.call(w.agent, "getTicket", { ticket: 1 })).data;
        expect(
            d.messages.map((m: { author: { name: string }; internal: boolean }) => [
                m.author.name,
                m.internal,
            ]),
        ).toEqual([
            ["Cara Customer", false],
            ["Abe Agent", true],
            ["Cody Customer", false],
            ["Cara Customer", false],
        ]);
        expect(tickets(w)).toHaveLength(1);
        // Your team's first reply stopped the first-response clock.
        expect(d.ticket.firstResponse.at).toBe(
            new Date(w.now.ms).toISOString().replace(/\.\d+Z$/, ".000Z"),
        );
    });

    it("follow edits and deletions", async () => {
        const w = await world();
        const root = tsAt(w.now.ms, 1);
        await w.send(message({ channel: ACME, user: "UCUST0001", text: "Exprt fails", ts: root }));
        const reply = tsAt(w.now.ms, 2);
        await w.send(
            message({
                channel: ACME,
                user: "UCUST0001",
                text: "secret: hunter2",
                ts: reply,
                thread: root,
            }),
        );
        expect(
            await w.send(
                edited({ channel: ACME, ts: root, text: "Export fails", user: "UCUST0001" }),
            ),
        ).toBe("edited");
        expect(await w.send(deleted({ channel: ACME, ts: reply }))).toBe("deleted");
        // Edits of messages owlbox never stored change nothing.
        expect(
            await w.send(
                edited({ channel: ACME, ts: tsAt(w.now.ms, 50), text: "x", user: "USTAFF001" }),
            ),
        ).toBe("ignored");
        const d = (await w.call(w.agent, "getTicket", { ticket: 1 })).data;
        expect(d.ticket.title).toBe("Export fails");
        expect(d.messages[0].editedAt).not.toBeNull();
        expect(d.messages[1]).toMatchObject({ deleted: true, text: "" });
        expect(JSON.stringify(w.app.db.all("SELECT * FROM messages"))).not.toContain("hunter2");
        // A change that leaves the text alone (the parent gaining a reply) is not an edit.
        expect(
            await w.send(
                edited({ channel: ACME, ts: root, text: "Export fails", user: "UCUST0001" }),
            ),
        ).toBe("ignored");
        // A parent with replies is deleted as a tombstone, not a message_deleted event.
        const tomb = edited({
            channel: ACME,
            ts: root,
            text: "This message was deleted.",
            user: "USLACKBOT",
        });
        (tomb.payload.event.message as Record<string, unknown>).subtype = "tombstone";
        expect(await w.send(tomb)).toBe("deleted");
        expect(tickets(w)[0]).toMatchObject({ title: "(message deleted)", status: "open" });
        expect(JSON.stringify(w.app.db.all("SELECT text FROM messages"))).not.toContain(
            "Export fails",
        );
        // A plain deletion of the first message does the same.
        await w.send(deleted({ channel: ACME, ts: root }));
        expect(tickets(w)[0]).toMatchObject({ title: "(message deleted)", status: "open" });
    });

    it("handle every event once, however often Slack delivers it", async () => {
        const w = await world();
        const root = tsAt(w.now.ms, 1);
        const first = message({
            channel: ACME,
            user: "UCUST0001",
            text: "Q",
            ts: root,
            eventId: "Ev0RETRY01",
        });
        expect(await w.send(first)).toBe("ticket");
        // A retry carries the same event_id (and a new envelope).
        expect(await w.send({ ...first, envelope_id: "env-retry", retry_attempt: 1 })).toBe(
            "duplicate",
        );
        // The same message under another event ID (say, from a second connection) is still one ticket.
        expect(
            await w.send(message({ channel: ACME, user: "UCUST0001", text: "Q", ts: root })),
        ).toBe("ignored");
        const r = reaction({
            channel: ACME,
            ts: root,
            user: "UAGENT001",
            reaction: "white_check_mark",
            eventId: "Ev0RETRY02",
        });
        expect(await w.send(r)).toBe("status");
        expect(await w.send(r)).toBe("duplicate");
        const reply = message({
            channel: ACME,
            user: "UCUST0001",
            text: "thanks",
            ts: tsAt(w.now.ms, 2),
            thread: root,
            eventId: "Ev0RETRY03",
        });
        await w.send(reply);
        await w.send(reply);
        expect(tickets(w)).toHaveLength(1);
        expect(w.app.db.all("SELECT * FROM messages")).toHaveLength(2);
        const actions = (
            w.app.db.all("SELECT action FROM audit WHERE ticket_id = 1") as { action: string }[]
        ).map((a) => a.action);
        expect(actions).toEqual(["ticket.created", "ticket.status", "ticket.status"]);
    });
});

describe("status changes from Slack", () => {
    it("follow emoji from your own people only", async () => {
        const w = await world();
        const root = tsAt(w.now.ms, 1);
        await w.send(message({ channel: ACME, user: "UCUST0001", text: "Q", ts: root }));
        // Customers can't close their own (or anyone's) tickets, and guests are customers.
        expect(
            await w.send(
                reaction({
                    channel: ACME,
                    ts: root,
                    user: "UCUST0001",
                    reaction: "white_check_mark",
                }),
            ),
        ).toBe("ignored");
        expect(
            await w.send(
                reaction({
                    channel: ACME,
                    ts: root,
                    user: "UGUEST001",
                    reaction: "white_check_mark",
                }),
            ),
        ).toBe("ignored");
        expect(tickets(w)[0].status).toBe("open");
        expect(
            await w.send(
                reaction({
                    channel: ACME,
                    ts: root,
                    user: "USTAFF001",
                    reaction: "hourglass_flowing_sand",
                }),
            ),
        ).toBe("status");
        expect(tickets(w)[0].status).toBe("pending");
        expect(
            await w.send(
                reaction({
                    channel: ACME,
                    ts: root,
                    user: "USTAFF001",
                    reaction: "white_check_mark::skin-tone-3",
                }),
            ),
        ).toBe("status");
        expect(tickets(w)[0].status).toBe("solved");
        // Other emoji, and reactions on replies, change nothing.
        expect(
            await w.send(
                reaction({ channel: ACME, ts: root, user: "USTAFF001", reaction: "tada" }),
            ),
        ).toBe("ignored");
        // 👀 reopens, and assigns the ticket to an inbox user who reacts.
        expect(
            await w.send(
                reaction({ channel: ACME, ts: root, user: "UAGENT001", reaction: "eyes" }),
            ),
        ).toBe("status");
        expect(tickets(w)[0]).toMatchObject({ status: "open", assignee_id: w.agent.userId });
        const log = (await w.call(w.admin, "listAudit", { ticket: 1 })).data.entries.map(
            (e: { actor: { name: string }; action: string }) => [e.actor.name, e.action],
        );
        expect(log).toContainEqual(["Sam Staff", "ticket.status"]);
    });

    it("reopen a pending or solved ticket when the customer replies", async () => {
        const w = await world();
        const root = tsAt(w.now.ms, 1);
        await w.send(message({ channel: ACME, user: "UCUST0001", text: "Q", ts: root }));
        await w.call(w.agent, "updateTicket", { ticket: 1, status: "solved" });
        await w.send(
            message({
                channel: ACME,
                user: "UAGENT001",
                text: "Anything else?",
                ts: tsAt(w.now.ms, 2),
                thread: root,
            }),
        );
        expect(tickets(w)[0].status).toBe("solved");
        await w.send(
            message({
                channel: ACME,
                user: "UCUST0001",
                text: "Yes, one more",
                ts: tsAt(w.now.ms, 3),
                thread: root,
            }),
        );
        expect(tickets(w)[0].status).toBe("open");
    });

    it("follow card buttons pressed by your own people", async () => {
        const w = await world();
        await w.send(
            message({ channel: ACME, user: "UCUST0001", text: "Q", ts: tsAt(w.now.ms, 1) }),
        );
        expect(await w.send(button({ user: "UAGENT001", action: "ticket.take", ticket: 1 }))).toBe(
            "assigned",
        );
        expect(
            await w.send(button({ user: "USTAFF001", action: "ticket.pending", ticket: 1 })),
        ).toBe("status");
        expect(tickets(w)[0]).toMatchObject({ status: "pending", assignee_id: w.agent.userId });
        // Someone outside your organisation, even claiming your team in the payload's `team`.
        expect(
            await w.send(button({ user: "UCUST0001", action: "ticket.solved", ticket: 1 })),
        ).toBe("ignored");
        expect(tickets(w)[0].status).toBe("pending");
        // A member who doesn't use the inbox can't take tickets, and is told so privately.
        expect(await w.send(button({ user: "USTAFF001", action: "ticket.take", ticket: 1 }))).toBe(
            "ignored",
        );
        expect(w.outbox().filter((m) => m.kind === "ephemeral")).toHaveLength(1);
        // Unknown actions and tickets.
        expect(
            await w.send(button({ user: "UAGENT001", action: "ticket.delete", ticket: 1 })),
        ).toBe("ignored");
        expect(
            await w.send(button({ user: "UAGENT001", action: "ticket.solved", ticket: 999 })),
        ).toBe("ignored");
        expect(
            await w.send(
                button({ user: "UAGENT001", action: "ticket.solved", ticket: "1 OR 1=1" }),
            ),
        ).toBe("ignored");
    });

    it("ignore envelopes that are not events or button presses", async () => {
        const w = await world();
        expect(
            await w.send({ type: "slash_commands", envelope_id: "x", payload: { command: "/x" } }),
        ).toBe("ignored");
        expect(
            await w.send({
                type: "events_api",
                envelope_id: "y",
                payload: { type: "url_verification" },
            }),
        ).toBe("ignored");
        expect(await w.send(null)).toBe("ignored");
        // Malformed timestamps are dropped, not stored.
        expect(
            await w.send(
                message({ channel: "CACME0001", user: "UCUST0001", text: "x", ts: "not-a-ts" }),
            ),
        ).toBe("ignored");
        expect(
            await w.send(
                message({
                    channel: "CACME0001",
                    user: "UCUST0001",
                    text: "x",
                    ts: "1765000000.1' OR 1=1",
                }),
            ),
        ).toBe("ignored");
        expect(await w.call(OPERATOR, "listTickets")).toMatchObject({ data: { tickets: [] } });
    });
});
