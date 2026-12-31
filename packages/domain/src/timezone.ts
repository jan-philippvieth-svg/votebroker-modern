/**
 * Timezone utilities, shared by api and web.
 * All "today" and daily window logic uses this module so that
 * the timezone is configured in one place and can later become a per-user setting.
 *
 * Internal timestamps stay UTC throughout the system.
 * Only day-boundary computation happens here, using the IANA timezone database
 * via the built-in Intl API — no third-party library required.
 *
 * Calendar days are not always 24 h long (DST transitions make them 23 or 25 h),
 * so stepping between days goes through `addDaysToDateString`, never through
 * millisecond arithmetic on a midnight instant.
 */

export const DEFAULT_TIMEZONE = "Europe/Berlin";

const DAY_MS = 86_400_000;

interface WallClock {
  year: number; month: number; day: number;
  hour: number; minute: number; second: number;
}

const wallClockFormats = new Map<string, Intl.DateTimeFormat>();

function wallClock(ms: number, tz: string): WallClock {
  let format = wallClockFormats.get(tz);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    wallClockFormats.set(tz, format);
  }
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, number>> = {};
  for (const p of format.formatToParts(new Date(ms))) parts[p.type] = Number(p.value);
  return {
    year: parts.year ?? 0, month: parts.month ?? 1, day: parts.day ?? 1,
    hour: parts.hour ?? 0, minute: parts.minute ?? 0, second: parts.second ?? 0,
  };
}

function parseDateString(dateStr: string): [number, number, number] {
  const [y, m, d] = dateStr.split("-").map(Number);
  return [y, m, d];
}

/**
 * Returns "YYYY-MM-DD" for `date` in the given IANA timezone.
 * Swedish locale produces ISO-format date strings natively.
 */
export function localDateString(date: Date = new Date(), tz: string = DEFAULT_TIMEZONE): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: tz }).format(date);
}

/** Returns the "YYYY-MM-DD" calendar date `days` days after `dateStr` (negative = before). */
export function addDaysToDateString(dateStr: string, days: number): string {
  const [y, m, d] = parseDateString(dateStr);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * Returns the UTC offset in minutes for `tz` at `date`.
 * e.g., Europe/Berlin winter → 60, summer → 120.
 * Used to adjust SQLite DATE() grouping for daily aggregations.
 */
export function utcOffsetMinutes(tz: string = DEFAULT_TIMEZONE, date: Date = new Date()): number {
  const ms = Math.floor(date.getTime() / 1000) * 1000;
  const w = wallClock(ms, tz);
  const wallAsUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return Math.round((wallAsUtc - ms) / 60_000);
}

/**
 * Returns the first instant of the calendar day `dateStr` ("YYYY-MM-DD") in `tz`.
 * That is local 00:00 — or, where a DST gap skips midnight (e.g. America/Santiago),
 * the first local time that exists on that day.
 */
export function startOfLocalDate(dateStr: string, tz: string = DEFAULT_TIMEZONE): Date {
  const [y, m, d] = parseDateString(dateStr);
  const naiveMidnight = Date.UTC(y, m - 1, d);
  // The offsets one day either side bracket every offset in force during the
  // day, so local midnight (or the gap end that replaces it) is among these.
  const offsets = new Set([
    utcOffsetMinutes(tz, new Date(naiveMidnight - DAY_MS)),
    utcOffsetMinutes(tz, new Date(naiveMidnight + DAY_MS)),
  ]);
  const onDate = [...offsets]
    .map(o => naiveMidnight - o * 60_000)
    .filter(t => localDateString(new Date(t), tz) === dateStr);
  const atMidnight = onDate.filter(t => {
    const w = wallClock(t, tz);
    return w.hour === 0 && w.minute === 0 && w.second === 0;
  });
  const candidates = atMidnight.length > 0 ? atMidnight : onDate;
  if (candidates.length === 0) throw new RangeError(`Cannot resolve start of ${dateStr} in ${tz}`);
  return new Date(Math.min(...candidates));
}

/** Returns the first instant of `date`'s calendar day in `tz` (see `startOfLocalDate`). */
export function startOfLocalDay(date: Date = new Date(), tz: string = DEFAULT_TIMEZONE): Date {
  return startOfLocalDate(localDateString(date, tz), tz);
}

/** Returns "YYYY-MM-DD" for today in `tz`. */
export function todayString(tz: string = DEFAULT_TIMEZONE): string {
  return localDateString(new Date(), tz);
}

/** Returns "YYYY-MM-DD" for yesterday in `tz`. */
export function yesterdayString(tz: string = DEFAULT_TIMEZONE): string {
  return addDaysToDateString(todayString(tz), -1);
}

/**
 * Returns UTC ISO strings bracketing the current calendar day in `tz`,
 * suitable for SQLite comparisons:
 *   WHERE created_at >= ? AND created_at < ?
 *
 * Example for Europe/Berlin in summer (UTC+2):
 *   startIso = "2026-06-12T22:00:00.000Z"  (Berlin 00:00)
 *   endIso   = "2026-06-13T22:00:00.000Z"  (Berlin 00:00 next day)
 *   dateStr  = "2026-06-13"
 * On DST transition days the window is 23 or 25 h long.
 */
export function todayBoundsUtc(tz: string = DEFAULT_TIMEZONE): {
  startIso: string;
  endIso:   string;
  dateStr:  string;
} {
  const dateStr = todayString(tz);
  return {
    startIso: startOfLocalDate(dateStr, tz).toISOString(),
    endIso:   startOfLocalDate(addDaysToDateString(dateStr, 1), tz).toISOString(),
    dateStr,
  };
}
