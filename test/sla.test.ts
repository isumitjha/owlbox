import { describe, expect, it } from "vitest";
import {
    addBusinessTime,
    businessTimeBetween,
    formatHours,
    HoursError,
    parseHours,
    zonedTime,
} from "../src/core/sla.ts";

const MIN = 60_000;
const H = 60 * MIN;
const utc = (s: string) => Date.parse(s);
const iso = (ms: number) => new Date(ms).toISOString();

describe("business hours", () => {
    it("parse, normalise and print back", () => {
        expect(parseHours("24/7")).toBeNull();
        expect(parseHours("")).toBeNull();
        const h = parseHours("mon-fri 9:00-17:30 Europe/Berlin");
        expect(h).toEqual({
            timeZone: "Europe/Berlin",
            days: [1, 2, 3, 4, 5],
            start: 540,
            end: 1050,
        });
        expect(formatHours(h)).toBe("Mon-Fri 09:00-17:30 Europe/Berlin");
        expect(formatHours(parseHours("Sun-Thu 08:00-16:00 Asia/Dubai"))).toBe(
            "Sun-Thu 08:00-16:00 Asia/Dubai",
        );
        expect(formatHours(parseHours("Fri-Mon 10:00-14:00 UTC"))).toBe(
            "Sun,Mon,Fri,Sat 10:00-14:00 UTC",
        );
        expect(parseHours(formatHours(parseHours("Fri-Mon 10:00-14:00 UTC")))).toEqual(
            parseHours("Fri-Mon 10:00-14:00 UTC"),
        );
        for (const bad of [
            "Mon-Fri 17:00-09:00 UTC",
            "Mon-Fri 09:00-17:00 Mars/Olympus",
            "Funday 09:00-17:00 UTC",
            "Mon-Fri 9-5 UTC",
            "Mon-Fri 09:00-25:00 UTC",
            "Mon-Fri",
        ])
            expect(() => parseHours(bad), bad).toThrow(HoursError);
    });

    it("convert wall-clock times in a zone to instants, across DST changes", () => {
        expect(iso(zonedTime(2026, 1, 15, 9 * 60, "Europe/Berlin"))).toBe(
            "2026-01-15T08:00:00.000Z",
        );
        expect(iso(zonedTime(2026, 7, 15, 9 * 60, "Europe/Berlin"))).toBe(
            "2026-07-15T07:00:00.000Z",
        );
        expect(iso(zonedTime(2026, 7, 15, 9 * 60, "Asia/Kolkata"))).toBe(
            "2026-07-15T03:30:00.000Z",
        );
        // 02:30 does not exist in Berlin on 29 March 2026; it moves an hour later.
        expect(iso(zonedTime(2026, 3, 29, 150, "Europe/Berlin"))).toBe("2026-03-29T01:30:00.000Z");
        // 02:30 happens twice on 25 October 2026; the second one counts.
        expect(iso(zonedTime(2026, 10, 25, 150, "Europe/Berlin"))).toBe("2026-10-25T01:30:00.000Z");
    });
});

describe("deadlines", () => {
    const berlin = parseHours("Mon-Fri 09:00-17:00 Europe/Berlin");

    it("run around the clock without business hours", () => {
        const t = utc("2026-06-13T23:00:00Z");
        expect(addBusinessTime(t, 90 * MIN, null)).toBe(t + 90 * MIN);
        expect(businessTimeBetween(t, t + 5 * H, null)).toBe(5 * H);
        expect(businessTimeBetween(t, t - 1, null)).toBe(0);
    });

    it("count only business hours, in the account's time zone", () => {
        // Wednesday 10:00 Berlin (08:00 UTC, summer) plus 1 hour.
        expect(iso(addBusinessTime(utc("2026-06-10T08:00:00Z"), H, berlin))).toBe(
            "2026-06-10T09:00:00.000Z",
        );
        // Asked before opening: the clock starts at 09:00.
        expect(iso(addBusinessTime(utc("2026-06-10T04:00:00Z"), 30 * MIN, berlin))).toBe(
            "2026-06-10T07:30:00.000Z",
        );
        // Asked at 16:30 Wednesday with 2 hours: 30 minutes today, 90 tomorrow from 09:00.
        expect(iso(addBusinessTime(utc("2026-06-10T14:30:00Z"), 2 * H, berlin))).toBe(
            "2026-06-11T08:30:00.000Z",
        );
        // A deadline that ends exactly at closing time stays on that day.
        expect(iso(addBusinessTime(utc("2026-06-10T14:00:00Z"), H, berlin))).toBe(
            "2026-06-10T15:00:00.000Z",
        );
        // Asked on Saturday: nothing counts until Monday 09:00.
        expect(iso(addBusinessTime(utc("2026-06-13T10:00:00Z"), H, berlin))).toBe(
            "2026-06-15T08:00:00.000Z",
        );
        // A three-day target in an eight-hour day.
        expect(iso(addBusinessTime(utc("2026-06-12T13:00:00Z"), 24 * H, berlin))).toBe(
            "2026-06-17T13:00:00.000Z",
        );
    });

    it("keep business hours on local time when the clocks change", () => {
        // Friday 27 March 2026, 16:00 in Berlin (CET, 15:00 UTC), plus 2 business hours: one on
        // Friday, one from Monday 09:00 CEST (07:00 UTC), after the weekend's change to summer time.
        expect(iso(addBusinessTime(utc("2026-03-27T15:00:00Z"), 2 * H, berlin))).toBe(
            "2026-03-30T08:00:00.000Z",
        );
        // And back: Friday 23 October 16:00 CEST (14:00 UTC) plus 2 hours is Monday 10:00 CET.
        expect(iso(addBusinessTime(utc("2026-10-23T14:00:00Z"), 2 * H, berlin))).toBe(
            "2026-10-26T09:00:00.000Z",
        );
        // New York changes on other dates: Friday 6 March 2026 16:00 EST, Monday 9 March EDT.
        const ny = parseHours("Mon-Fri 09:00-17:00 America/New_York");
        expect(iso(addBusinessTime(utc("2026-03-06T21:00:00Z"), 2 * H, ny))).toBe(
            "2026-03-09T14:00:00.000Z",
        );
    });

    it("handle weeks that start on Sunday and zones with half-hour offsets", () => {
        const dubai = parseHours("Sun-Thu 08:00-16:00 Asia/Dubai");
        // Thursday 15:00 Dubai (11:00 UTC) plus 2 hours: Sunday 09:00 Dubai.
        expect(iso(addBusinessTime(utc("2026-06-11T11:00:00Z"), 2 * H, dubai))).toBe(
            "2026-06-14T05:00:00.000Z",
        );
        const india = parseHours("Mon-Sat 10:00-18:00 Asia/Kolkata");
        expect(iso(addBusinessTime(utc("2026-06-13T12:00:00Z"), 60 * MIN, india))).toBe(
            "2026-06-15T05:00:00.000Z",
        );
    });

    it("measure business time between two instants, the inverse of adding it", () => {
        const start = utc("2026-06-10T14:30:00Z");
        expect(businessTimeBetween(start, utc("2026-06-11T08:30:00Z"), berlin)).toBe(2 * H);
        expect(
            businessTimeBetween(utc("2026-06-13T00:00:00Z"), utc("2026-06-14T23:00:00Z"), berlin),
        ).toBe(0);
        for (const minutes of [1, 59, 480, 481, 2400, 10_000]) {
            const end = addBusinessTime(start, minutes * MIN, berlin);
            expect(businessTimeBetween(start, end, berlin), String(minutes)).toBe(minutes * MIN);
        }
    });
});
