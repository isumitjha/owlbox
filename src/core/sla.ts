// Response clocks: deadlines counted in business hours, in the account's own time zone.
// No dependencies: the time zone rules come from the Intl data built into Node.

/**
 * When an account's clock runs: on these weekdays (0 = Sunday), between start and end. An end
 * before the start is on the next day: the night belongs to the day it starts on.
 */
export interface Hours {
    timeZone: string;
    days: number[];
    /** Minutes after local midnight. */
    start: number;
    end: number;
    /** Local dates (YYYY-MM-DD) on which the clock does not run. */
    holidays?: ReadonlySet<string>;
}

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export class HoursError extends Error {}

export function validTimeZone(tz: string): boolean {
    if (!/^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/.test(tz)) return false;
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: tz });
        return true;
    } catch {
        return false;
    }
}

function clock(text: string): number {
    const m = /^(\d{1,2}):(\d{2})$/.exec(text);
    if (!m) throw new HoursError(`${text} is not a time such as 09:00`);
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h > 24 || min > 59 || (h === 24 && min > 0)) throw new HoursError(`${text} is not a time`);
    return h * 60 + min;
}

function dayList(text: string): number[] {
    const days = new Set<number>();
    for (const part of text.toLowerCase().split(",")) {
        const [from, to] = part.split("-").map((d) => DAY_NAMES.indexOf(d.trim().slice(0, 3)));
        if (from === undefined || from < 0 || (to !== undefined && to < 0))
            throw new HoursError(`${part} is not a day or a range of days such as Mon-Fri`);
        if (to === undefined) {
            days.add(from);
            continue;
        }
        // Ranges may wrap around the weekend: Sun-Thu, or Fri-Mon.
        for (let d = from; ; d = (d + 1) % 7) {
            days.add(d);
            if (d === to) break;
        }
    }
    return [...days].sort((a, b) => a - b);
}

/**
 * Parses "Mon-Fri 09:00-17:00 Europe/Berlin", or "Sun-Thu 22:00-06:00 UTC" for nights. "24/7" and
 * "" mean no business hours: the clock always runs. Holidays are kept separately (see
 * parseHolidays).
 */
export function parseHours(spec: string): Hours | null {
    const text = spec.trim();
    if (text === "" || text === "24/7") return null;
    const parts = text.split(/\s+/);
    if (parts.length !== 3)
        throw new HoursError('business hours look like "Mon-Fri 09:00-17:00 Europe/Berlin"');
    const [days, times, timeZone] = parts as [string, string, string];
    const [from, to] = times.split("-");
    if (from === undefined || to === undefined)
        throw new HoursError(`${times} is not a range of times such as 09:00-17:00`);
    const start = clock(from);
    const end = clock(to);
    if (start === 24 * 60) throw new HoursError("the hours must start before 24:00");
    if (end === start)
        throw new HoursError("the start and the end must differ (for whole days, 00:00-24:00)");
    if (!validTimeZone(timeZone))
        throw new HoursError(`${timeZone} is not a time zone such as Europe/Berlin`);
    return { timeZone, days: dayList(days), start, end };
}

const MAX_HOLIDAYS = 200;

/**
 * Parses dates such as "2026-12-25, 2026-12-26" (commas, spaces or line breaks between them) into
 * a sorted list without repeats. An empty text is no holidays.
 */
export function parseHolidays(text: string): string[] {
    const dates = new Set<string>();
    for (const date of text.split(/[\s,]+/).filter(Boolean)) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
        const t = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
        if (t === null || t.toISOString().slice(0, 10) !== date)
            throw new HoursError(`${date} is not a date such as 2026-12-25`);
        dates.add(date);
    }
    if (dates.size > MAX_HOLIDAYS) throw new HoursError(`at most ${MAX_HOLIDAYS} holidays`);
    return [...dates].sort();
}

const hhmm = (m: number) =>
    `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** The canonical text for business hours; parseHours reads it back. */
export function formatHours(h: Hours | null): string {
    if (h === null) return "24/7";
    const runs: string[] = [];
    let i = 0;
    while (i < h.days.length) {
        let j = i;
        while (j + 1 < h.days.length && (h.days[j + 1] as number) === (h.days[j] as number) + 1)
            j++;
        const a = DAY_LABELS[h.days[i] as number];
        const b = DAY_LABELS[h.days[j] as number];
        runs.push(i === j ? (a as string) : j === i + 1 ? `${a},${b}` : `${a}-${b}`);
        i = j + 1;
    }
    return `${runs.join(",")} ${hhmm(h.start)}-${hhmm(h.end)} ${h.timeZone}`;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The wall-clock date and time in `timeZone` at instant `ms`. */
export function wall(ms: number, timeZone: string) {
    let f = formatters.get(timeZone);
    if (f === undefined) {
        f = new Intl.DateTimeFormat("en-US", {
            timeZone,
            hourCycle: "h23",
            year: "numeric",
            month: "numeric",
            day: "numeric",
            hour: "numeric",
            minute: "numeric",
            second: "numeric",
        });
        formatters.set(timeZone, f);
    }
    const p: Record<string, number> = {};
    for (const part of f.formatToParts(ms)) {
        if (part.type !== "literal") p[part.type] = Number(part.value);
    }
    return {
        y: p.year as number,
        mo: p.month as number,
        d: p.day as number,
        minutes: (p.hour as number) * 60 + (p.minute as number),
        s: p.second as number,
    };
}

/** How far `timeZone` is ahead of UTC at instant `ms`, in milliseconds. */
function offset(ms: number, timeZone: string): number {
    const w = wall(ms, timeZone);
    const asUtc = Date.UTC(w.y, w.mo - 1, w.d, 0, w.minutes, w.s);
    return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant when the wall clock in `timeZone` shows `minutes` past midnight on y-mo-d. A time
 * the clock skips (spring forward) moves later by the length of the gap; a time that happens
 * twice (fall back) is its second occurrence.
 */
export function zonedTime(y: number, mo: number, d: number, minutes: number, tz: string): number {
    const guess = Date.UTC(y, mo - 1, d, 0, minutes);
    const first = guess - offset(guess, tz);
    const second = guess - offset(first, tz);
    return Math.max(first, second);
}

/** Calendar days after y-mo-d, as a date (no time zone involved). */
function addDays(y: number, mo: number, d: number, days: number) {
    const t = new Date(Date.UTC(y, mo - 1, d + days));
    return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

/**
 * The business windows, in UTC instants, of each local day from the day before the one `from`
 * falls on (whose night may reach into it).
 */
function* windows(from: number, h: Hours): Generator<[number, number]> {
    const w = wall(from, h.timeZone);
    // A year of days without one business day means the hours are empty; stop rather than spin.
    for (let i = -1; i < 400; i++) {
        const day = addDays(w.y, w.mo, w.d, i);
        const date = new Date(Date.UTC(day.y, day.mo - 1, day.d));
        if (!h.days.includes(date.getUTCDay())) continue;
        if (h.holidays?.has(date.toISOString().slice(0, 10))) continue;
        const start = zonedTime(day.y, day.mo, day.d, h.start, h.timeZone);
        const close = h.end > h.start ? day : addDays(day.y, day.mo, day.d, 1);
        const end = zonedTime(close.y, close.mo, close.d, h.end, h.timeZone);
        if (end > from) yield [start, end];
    }
}

/** The instant when `duration` of business time has passed since `start`. */
export function addBusinessTime(start: number, duration: number, h: Hours | null): number {
    if (h === null || duration <= 0) return start + Math.max(0, duration);
    let left = duration;
    for (const [ws, we] of windows(start, h)) {
        const from = Math.max(start, ws);
        if (left <= we - from) return from + left;
        left -= we - from;
    }
    throw new HoursError("these business hours have no working time");
}

/** Business time between two instants (0 if `b` is not after `a`). */
export function businessTimeBetween(a: number, b: number, h: Hours | null): number {
    if (b <= a) return 0;
    if (h === null) return b - a;
    let total = 0;
    for (const [ws, we] of windows(a, h)) {
        if (ws >= b) break;
        total += Math.min(we, b) - Math.max(ws, a);
    }
    return total;
}

export { DAY, MINUTE };
