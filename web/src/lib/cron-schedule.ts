/**
 * Cron-style schedules for jobs that run on the user's container.
 *
 * People write the five-field form they already know ("*\/15 * * * *"). On the
 * container a systemd timer runs it, so the schedule is turned into an
 * OnCalendar line. Every field is expanded into explicit numbers first, which
 * keeps the conversion small. The only user-supplied text in that line is a
 * validated IANA time-zone name.
 *
 * Not supported on purpose: names (MON, JAN), "?", "L" and friends, seconds,
 * and setting both day-of-month and day-of-week (cron treats that as "either",
 * systemd as "both", and people are surprised by either). Runs closer together
 * than every 5 minutes are refused: the container is small and shared with the
 * app.
 */

export const MIN_GAP_MINUTES = 5;

const SAFE_ZONE_NAME = /^[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*$/;
const supportedZones = new Set(
  ((Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone") ?? [])
);
supportedZones.add("UTC");

export class TimeZoneError extends Error {}

/** Validate a named IANA zone and return its canonical IANA identifier. */
export function parseTimeZone(input: string): string {
  const zone = input.trim();
  if (
    !zone ||
    zone.length > 100 ||
    !SAFE_ZONE_NAME.test(zone) ||
    zone.split("/").some((part) => part === "." || part === "..")
  ) {
    throw new TimeZoneError("Use a named IANA time zone, such as UTC or Europe/Berlin.");
  }
  let canonical: string;
  try {
    canonical = new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
    // Intl also accepts fixed-offset strings such as GMT+03:00. They are useful
    // for formatting, but they are not named IANA zones and cannot be trusted
    // to match systemd's installed time-zone database.
    if (!supportedZones.has(canonical)) {
      throw new TimeZoneError("Use a named IANA time zone, such as UTC or Europe/Berlin.");
    }
  } catch (error) {
    if (error instanceof TimeZoneError) throw error;
    throw new TimeZoneError("That is not a recognized IANA time zone.");
  }
  return canonical;
}

export function isTimeZone(input: string): boolean {
  try {
    parseTimeZone(input);
    return true;
  } catch {
    return false;
  }
}

export type Schedule = {
  /** The expression as normalised for storage, such as "*\/15 * * * *". */
  expression: string;
  minutes: number[];
  hours: number[];
  /** Days of the month 1-31, empty for "every day". */
  days: number[];
  /** Months 1-12, empty for "every month". */
  months: number[];
  /** Days of the week 0-6 with 0 as Sunday, empty for "every day". */
  weekdays: number[];
};

export class ScheduleError extends Error {}

const NICKNAMES: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
};

type Range = { name: string; min: number; max: number };
const FIELDS: Range[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
];

const NUMBER = /^\d{1,2}$/;

function parseField(raw: string, f: Range): number[] {
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    if (part === "") throw new ScheduleError(`The ${f.name} field has an empty item.`);
    const [rangeText, stepText, extra] = part.split("/");
    if (extra !== undefined) throw new ScheduleError(`The ${f.name} field has more than one "/".`);
    let step = 1;
    if (stepText !== undefined) {
      if (!NUMBER.test(stepText) || Number(stepText) < 1) {
        throw new ScheduleError(`The step in the ${f.name} field must be a whole number of 1 or more.`);
      }
      step = Number(stepText);
    }
    let lo: number;
    let hi: number;
    if (rangeText === "*") {
      lo = f.min;
      // Day of week 7 is Sunday again; "*" stops at 6.
      hi = f.name === "day of week" ? 6 : f.max;
    } else if (rangeText.includes("-")) {
      const [a, b, more] = rangeText.split("-");
      if (more !== undefined || !NUMBER.test(a ?? "") || !NUMBER.test(b ?? "")) {
        throw new ScheduleError(`"${rangeText}" is not a valid range in the ${f.name} field.`);
      }
      lo = Number(a);
      hi = Number(b);
    } else {
      if (!NUMBER.test(rangeText)) {
        throw new ScheduleError(`"${rangeText}" is not a number in the ${f.name} field.`);
      }
      lo = Number(rangeText);
      // "5/10" means from 5 to the end in steps of 10, as in cron.
      hi = stepText !== undefined ? f.max : lo;
    }
    if (lo < f.min || hi > f.max) {
      throw new ScheduleError(`The ${f.name} field takes ${f.min} to ${f.max}.`);
    }
    if (lo > hi) throw new ScheduleError(`"${rangeText}" counts down; write the smaller number first.`);
    for (let v = lo; v <= hi; v += step) out.add(f.name === "day of week" && v === 7 ? 0 : v);
  }
  return [...out].sort((a, b) => a - b);
}

/** A field that lists every possible value is the same as "*". */
function isEvery(values: number[], f: Range) {
  const max = f.name === "day of week" ? 6 : f.max;
  return values.length === max - f.min + 1;
}

function normaliseText(value: string) {
  return value.trim().replace(/\s+/g, " ");
}

/** Read an expression. Throws ScheduleError with a message fit to show to the person. */
export function parseSchedule(input: string): Schedule {
  const text = normaliseText(input);
  if (!text) throw new ScheduleError("Enter a schedule, for example */15 * * * * for every 15 minutes.");
  if (text.length > 100) throw new ScheduleError("That schedule is too long.");
  // Own keys only: "constructor" or "toString" must not reach the object's built-in properties.
  const nicknameKey = text.toLowerCase();
  const expanded = Object.hasOwn(NICKNAMES, nicknameKey) ? NICKNAMES[nicknameKey] : text;
  if (expanded.startsWith("@")) {
    throw new ScheduleError("Use @hourly, @daily, @weekly or @monthly, or write all five fields.");
  }
  const fields = expanded.split(" ");
  if (fields.length !== 5) {
    throw new ScheduleError(
      "A schedule has five fields: minute, hour, day of month, month, day of week. For example 30 3 * * * is every day at 03:30 in the selected time zone."
    );
  }
  const parsed = fields.map((raw, i) => parseField(raw, FIELDS[i]));
  const [minutes, hours, days, months, weekdays] = parsed;
  const dayLimited = !isEvery(days, FIELDS[2]);
  const weekLimited = !isEvery(weekdays, FIELDS[4]);
  if (dayLimited && weekLimited) {
    throw new ScheduleError(
      "Set either the day of the month or the day of the week, not both. Cron and systemd read that differently, so it is not allowed."
    );
  }
  const schedule: Schedule = {
    expression: expanded,
    minutes,
    hours,
    days: dayLimited ? days : [],
    months: isEvery(months, FIELDS[3]) ? [] : months,
    weekdays: weekLimited ? weekdays : [],
  };
  const gap = smallestGapMinutes(schedule);
  if (gap !== null && gap < MIN_GAP_MINUTES) {
    throw new ScheduleError(
      `That would run every ${gap} minute${gap === 1 ? "" : "s"}. Jobs run at most once every ${MIN_GAP_MINUTES} minutes so they do not starve your app.`
    );
  }
  return schedule;
}

/** Smallest time between two runs on the days the job runs, null when it runs once a day or less. */
function smallestGapMinutes(s: Schedule): number | null {
  const times: number[] = [];
  for (const h of s.hours) for (const m of s.minutes) times.push(h * 60 + m);
  if (times.length < 2) return null;
  times.sort((a, b) => a - b);
  let min = Infinity;
  for (let i = 1; i < times.length; i++) min = Math.min(min, times[i] - times[i - 1]);
  // The last run of one active day and the first of the next can be closer together
  // than any two runs on a single day. That wrap is a real gap only when two active
  // days are adjacent, which must be checked for restricted days and weekdays too.
  if (hasAdjacentActiveDays(s)) {
    min = Math.min(min, times[0] + (1440 - times[times.length - 1]));
  }
  return min;
}

/** True when two active days can land on consecutive calendar dates. */
function hasAdjacentActiveDays(s: Schedule): boolean {
  if (s.weekdays.length > 0) {
    // Every active week has all seven weekdays, so adjacency is the cyclic next one.
    return s.weekdays.some((d) => s.weekdays.includes((d + 1) % 7));
  }
  const days = s.days.length > 0 ? s.days : Array.from({ length: 31 }, (_, i) => i + 1);
  const months = s.months.length > 0 ? s.months : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  // February reaches the 29th in a leap year; other months have a fixed length.
  const lastDay = (m: number) => (m === 2 ? 29 : new Date(Date.UTC(2000, m, 0)).getUTCDate());
  // Two listed days next to each other in the same active month.
  if (months.some((m) => days.some((d) => days.includes(d + 1) && d + 1 <= lastDay(m)))) return true;
  if (!days.includes(1)) return false;
  // A month boundary: the last day of an active month and day 1 of the next one,
  // including December to January. Both the 28th and the 29th can end February.
  for (const m of months) {
    const next = m === 12 ? 1 : m + 1;
    if (!months.includes(next)) continue;
    if (m === 2 ? days.includes(28) || days.includes(29) : days.includes(lastDay(m))) return true;
  }
  return false;
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * The OnCalendar value for a timer. Built from numbers, fixed day names and a
 * validated IANA zone, so arbitrary user text cannot reach a unit file.
 */
export function toOnCalendar(s: Schedule, timeZone = "UTC"): string {
  const zone = parseTimeZone(timeZone);
  const dow = s.weekdays.length ? `${s.weekdays.map((d) => DAY_NAMES[d]).join(",")} ` : "";
  const month = s.months.length ? s.months.map((m) => String(m).padStart(2, "0")).join(",") : "*";
  const day = s.days.length ? s.days.map((d) => String(d).padStart(2, "0")).join(",") : "*";
  const hour = s.hours.map((h) => String(h).padStart(2, "0")).join(",");
  const minute = s.minutes.map((m) => String(m).padStart(2, "0")).join(",");
  return `${dow}*-${month}-${day} ${hour}:${minute}:00 ${zone}`;
}

const two = (n: number) => String(n).padStart(2, "0");

/** A short plain-language reading, or the expression itself when it is too unusual to put in words. */
export function describeSchedule(s: Schedule, timeZone = "UTC"): string {
  const zone = parseTimeZone(timeZone);
  const allHours = s.hours.length === 24;
  const onlyDaysOrAll = s.months.length === 0;
  if (s.days.length === 0 && s.weekdays.length === 0 && onlyDaysOrAll) {
    if (allHours && s.minutes.length === 60) return "Every minute";
    if (allHours && s.minutes.length === 1) return s.minutes[0] === 0 ? "Every hour" : `Every hour at :${two(s.minutes[0])}`;
    if (allHours) {
      const step = evenStep(s.minutes, 60);
      if (step) return `Every ${step} minutes`;
    }
    if (s.hours.length === 1 && s.minutes.length === 1) return `Every day at ${two(s.hours[0])}:${two(s.minutes[0])} ${zone}`;
    if (s.minutes.length === 1) {
      const step = evenStep(s.hours, 24);
      if (step) return `Every ${step} hours at :${two(s.minutes[0])}`;
    }
  }
  if (s.weekdays.length > 0 && s.days.length === 0 && s.months.length === 0 && s.hours.length === 1 && s.minutes.length === 1) {
    const days = s.weekdays.length === 7 ? "day" : s.weekdays.map((d) => DAY_NAMES[d]).join(", ");
    return `${days} at ${two(s.hours[0])}:${two(s.minutes[0])} ${zone}`;
  }
  if (s.days.length > 0 && s.months.length === 0 && s.hours.length === 1 && s.minutes.length === 1) {
    return `Day ${s.days.join(", ")} of each month at ${two(s.hours[0])}:${two(s.minutes[0])} ${zone}`;
  }
  return `${s.expression} (${zone})`;
}

/** n when the values are 0, n, 2n... all the way around a cycle of `size`, otherwise null. */
function evenStep(values: number[], size: number): number | null {
  if (values.length < 2 || values[0] !== 0) return null;
  const step = values[1] - values[0];
  if (step < 1 || size % step !== 0 || values.length !== size / step) return null;
  return values.every((v, i) => v === i * step) ? step : null;
}

type LocalParts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

function localPartsAt(date: Date, formatter: Intl.DateTimeFormat): LocalParts {
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

function zoneOffsetAt(instant: number, formatter: Intl.DateTimeFormat): number {
  const local = localPartsAt(new Date(instant), formatter);
  const localAsUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
  return localAsUtc - Math.floor(instant / 60_000) * 60_000;
}

/** Candidate UTC offsets around a local date, including both sides of DST changes. */
function offsetsAroundLocalDate(date: number, formatter: Intl.DateTimeFormat): number[] {
  const hour = 60 * 60_000;
  const offsets = new Set<number>();
  for (const delta of [-36, -24, -12, 0, 12, 24, 36]) {
    offsets.add(zoneOffsetAt(date + delta * hour, formatter));
  }
  return [...offsets];
}

function isSameLocalMinute(parts: LocalParts, year: number, month: number, day: number, hour: number, minute: number) {
  return parts.year === year && parts.month === month && parts.day === day && parts.hour === hour && parts.minute === minute && parts.second === 0;
}

/**
 * The next instant after `from` that the schedule fires in `timeZone`, or null
 * if it never does within about five years. Searching local calendar dates and
 * resolving each wall time against nearby offsets skips spring-forward gaps
 * and considers both occurrences of a repeated fall-back time, like systemd.
 */
export function nextRun(s: Schedule, from: Date, timeZone = "UTC"): Date | null {
  const zone = parseTimeZone(timeZone);
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const now = from.getTime();
  const localNow = localPartsAt(from, formatter);
  let date = Date.UTC(localNow.year, localNow.month - 1, localNow.day);
  const limit = date + 5 * 366 * 24 * 3600_000;
  const wallTimes = s.hours.flatMap((hour) => s.minutes.map((minute) => ({ hour, minute })));

  while (date <= limit) {
    const localDate = new Date(date);
    const year = localDate.getUTCFullYear();
    const month = localDate.getUTCMonth() + 1;
    const day = localDate.getUTCDate();
    const weekday = localDate.getUTCDay();
    const matchesDate =
      (!s.months.length || s.months.includes(month)) &&
      (!s.days.length || s.days.includes(day)) &&
      (!s.weekdays.length || s.weekdays.includes(weekday));

    if (matchesDate) {
      const offsets = offsetsAroundLocalDate(date, formatter);
      let nextInstant: number | null = null;
      for (const { hour, minute } of wallTimes) {
        const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute);
        for (const offset of offsets) {
          const instant = wallAsUtc - offset;
          if (instant <= now || (nextInstant !== null && instant >= nextInstant)) continue;
          if (isSameLocalMinute(localPartsAt(new Date(instant), formatter), year, month, day, hour, minute)) {
            nextInstant = instant;
          }
        }
      }
      if (nextInstant !== null) return new Date(nextInstant);
    }
    date += 24 * 60 * 60_000;
  }
  return null;
}
