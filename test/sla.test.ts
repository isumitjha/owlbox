import { describe, expect, it } from "vitest";
import {
    addBusinessTime,
    businessTimeBetween,
    formatHours,
    type Hours,
    HoursError,
    parseHolidays,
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
        expect(parseHours("Sun-Thu 22:00-6:00 UTC")).toMatchObject({ start: 1320, end: 360 });
        expect(formatHours(parseHours("Sun-Thu 22:00-6:00 UTC"))).toBe("Sun-Thu 22:00-06:00 UTC");
        for (const bad of [
            "Mon-Fri 09:00-09:00 UTC",
            "Mon-Fri 24:00-06:00 UTC",
            "Mon-Fri 09:00-17:00 Mars/Olympus",
            "Funday 09:00-17:00 UTC",
            "Mon-Fri 9-5 UTC",
            "Mon-Fri 09:00-25:00 UTC",
            "Mon-Fri",
        ])
            expect(() => parseHours(bad), bad).toThrow(HoursError);
    });

    it("parse holidays as a sorted list of dates", () => {
        expect(parseHolidays("")).toEqual([]);
        expect(parseHolidays("2026-12-26, 2026-12-25\n2026-12-25")).toEqual([
            "2026-12-25",
            "2026-12-26",
        ]);
        for (const bad of ["2026-02-30", "25.12.2026", "2026-1-5", "tomorrow"])
            expect(() => parseHolidays(bad), bad).toThrow(HoursError);
        const days = Array.from({ length: 201 }, (_, i) =>
            iso(Date.UTC(2026, 0, 1 + i)).slice(0, 10),
        );
        expect(() => parseHolidays(days.join(","))).toThrow("at most 200 holidays");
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

    it("run through the night when the hours end before they start", () => {
        const nights = parseHours("Sun-Thu 22:00-06:00 UTC");
        // Monday 23:00 plus 2 hours: Tuesday 01:00, the same night.
        expect(iso(addBusinessTime(utc("2026-06-08T23:00:00Z"), 2 * H, nights))).toBe(
            "2026-06-09T01:00:00.000Z",
        );
        // Tuesday 03:00 is still Monday's night: three hours to 06:00, the fourth from 22:00.
        expect(iso(addBusinessTime(utc("2026-06-09T03:00:00Z"), 4 * H, nights))).toBe(
            "2026-06-09T23:00:00.000Z",
        );
        // Thursday's night ends on Friday at 06:00; the next one starts on Sunday at 22:00.
        expect(iso(addBusinessTime(utc("2026-06-12T07:00:00Z"), H, nights))).toBe(
            "2026-06-14T23:00:00.000Z",
        );
        expect(
            businessTimeBetween(utc("2026-06-08T20:00:00Z"), utc("2026-06-10T08:00:00Z"), nights),
        ).toBe(16 * H);
        // A holiday on Monday takes Monday's night, not the end of Sunday's.
        const monday = { ...nights, holidays: new Set(["2026-06-08"]) } as Hours;
        expect(iso(addBusinessTime(utc("2026-06-08T01:00:00Z"), H, monday))).toBe(
            "2026-06-08T02:00:00.000Z",
        );
        expect(iso(addBusinessTime(utc("2026-06-08T21:00:00Z"), H, monday))).toBe(
            "2026-06-09T23:00:00.000Z",
        );
        // Berlin moves to summer time during Saturday night, 28 to 29 March 2026: the night from
        // 22:00 CET to 06:00 CEST is seven hours long.
        const berlinNight = parseHours("Sat 22:00-06:00 Europe/Berlin");
        expect(
            businessTimeBetween(
                utc("2026-03-28T12:00:00Z"),
                utc("2026-03-29T12:00:00Z"),
                berlinNight,
            ),
        ).toBe(7 * H);
        expect(iso(addBusinessTime(utc("2026-03-28T21:00:00Z"), 7 * H, berlinNight))).toBe(
            "2026-03-29T04:00:00.000Z",
        );
    });

    it("skip holidays, which are dates in the account's time zone", () => {
        const off = (spec: string) =>
            ({ ...parseHours(spec), holidays: new Set(["2026-06-11"]) }) as Hours;
        // Wednesday 16:30 Berlin plus 2 hours: 30 minutes today, none on Thursday, 90 on Friday.
        const berlinOff = off("Mon-Fri 09:00-17:00 Europe/Berlin");
        expect(iso(addBusinessTime(utc("2026-06-10T14:30:00Z"), 2 * H, berlinOff))).toBe(
            "2026-06-12T08:30:00.000Z",
        );
        expect(
            businessTimeBetween(
                utc("2026-06-10T14:30:00Z"),
                utc("2026-06-12T08:30:00Z"),
                berlinOff,
            ),
        ).toBe(2 * H);
        // In Tokyo, 11 June begins at 15:00 UTC on the 10th: Wednesday 16:00 plus 2 hours is
        // Friday 10:00 there.
        expect(
            iso(
                addBusinessTime(
                    utc("2026-06-10T07:00:00Z"),
                    2 * H,
                    off("Mon-Fri 09:00-17:00 Asia/Tokyo"),
                ),
            ),
        ).toBe("2026-06-12T01:00:00.000Z");
    });

    it("measure business time between two instants, the inverse of adding it", () => {
        const start = utc("2026-06-10T14:30:00Z");
        expect(businessTimeBetween(start, utc("2026-06-11T08:30:00Z"), berlin)).toBe(2 * H);
        expect(
            businessTimeBetween(utc("2026-06-13T00:00:00Z"), utc("2026-06-14T23:00:00Z"), berlin),
        ).toBe(0);
        const nights = parseHours("Mon-Fri 20:00-04:30 America/New_York");
        for (const minutes of [1, 59, 480, 481, 2400, 10_000]) {
            const end = addBusinessTime(start, minutes * MIN, berlin);
            expect(businessTimeBetween(start, end, berlin), String(minutes)).toBe(minutes * MIN);
            const late = addBusinessTime(start, minutes * MIN, nights);
            expect(businessTimeBetween(start, late, nights), String(minutes)).toBe(minutes * MIN);
        }
    });
});
