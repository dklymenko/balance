// Calendar-date helpers for bank feeds. Providers send Unix seconds; the
// ledger stores calendar dates, which depend on the user's time zone (a
// 23:30 charge in New York is the next day in UTC). Uses only Intl.

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    // Throws RangeError for an unknown IANA zone.
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

function wallClock(ms: number, timeZone: string) {
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(ms))) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour === 24 ? 0 : parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

// Latest instant we accept from a provider (9999-12-31T23:59:59Z). Anything
// larger is almost certainly milliseconds sent as seconds.
const MAX_UNIX_SECONDS = 253_402_300_799;

// Unix seconds → YYYY-MM-DD in `timeZone`. Null for zero, negative,
// non-integer-ish or out-of-range input.
export function unixToDate(seconds: number, timeZone: string): string | null {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_UNIX_SECONDS) return null;
  const w = wallClock(Math.floor(seconds) * 1000, timeZone);
  return `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}`;
}

const SECONDS_PER_DAY = 86_400;

// Unix seconds from a bank feed → YYYY-MM-DD. Banks commonly send a date-only
// value ("posted Dec 1") as midnight UTC; read in a zone west of UTC that
// instant is the evening before, so the row would land a day early. A
// timestamp that is exactly midnight UTC is therefore taken as a date-only
// value and keeps its UTC calendar date; any other instant is a real time and
// is converted in `timeZone` (a 23:30 charge in New York stays on its day).
// Null for the same inputs unixToDate rejects.
export function bankDate(seconds: number, timeZone: string): string | null {
  if (Number.isInteger(seconds) && seconds % SECONDS_PER_DAY === 0) return unixToDate(seconds, "UTC");
  return unixToDate(seconds, timeZone);
}

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

// Whole days since 1970-01-01 for a valid YYYY-MM-DD.
export function dayNumber(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
}

function offsetMs(utcMs: number, timeZone: string): number {
  const w = wallClock(utcMs, timeZone);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

// Unix seconds of local midnight starting `date` in `timeZone` (plus
// `addDays`). Two passes settle the offset across a DST change.
export function startOfDayUnix(date: string, timeZone: string, addDays = 0): number {
  const [y, m, d] = date.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d + addDays);
  const first = offsetMs(guess, timeZone);
  let t = guess - first;
  const second = offsetMs(t, timeZone);
  if (second !== first) t = guess - second;
  return Math.floor(t / 1000);
}

// Calendar date (YYYY-MM-DD) of the instant `ms` in `timeZone` — e.g. the
// household's "today" for a bank pull.
export function dateInTimeZone(ms: number, timeZone: string): string {
  const w = wallClock(ms, timeZone);
  return `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}`;
}
