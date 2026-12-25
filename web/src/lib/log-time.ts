/** How timestamps are written in the log views (Settings > Appearance > Log timestamps). */

import type { LogTime } from "@/lib/display";

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** A time of day in the reader's own zone, on a 24 or 12 hour clock. */
function localClock(d: Date, hour12: boolean, millis: boolean): string {
  const hours = hour12 ? d.getHours() % 12 || 12 : d.getHours();
  const time = `${pad(hours)}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${millis ? `.${pad(d.getMilliseconds(), 3)}` : ""}`;
  return hour12 ? `${time} ${d.getHours() < 12 ? "AM" : "PM"}` : time;
}

/** How long ago, in one unit. A time slightly ahead of this device's clock is "now". */
export function formatAge(then: number, now: number): string {
  const seconds = Math.floor((now - then) / 1000);
  if (seconds < 1) return "now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

/** A build log line's time. "default" is what the build log has always shown: local, 24 hour, milliseconds. */
export function formatBuildTime(iso: string, format: LogTime, now = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  if (format === "utc") return d.toISOString();
  if (format === "relative") return formatAge(d.getTime(), now);
  return localClock(d, format === "12h", true);
}

/** The timestamp a journal line starts with. It must name its zone: a time of unknown zone is never converted. */
const STAMP = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:[.,](\d+))?(Z|[+-]\d{2}:?\d{2})(?=\s)/;

/** The leading timestamp of a runtime log line as the server wrote it, or null when it has none. */
export function logStamp(line: string): string | null {
  return STAMP.exec(line)?.[0] ?? null;
}

/**
 * A runtime log line with its leading timestamp rewritten. "default" keeps the
 * line as the server wrote it, and so does a line without a timestamp this can
 * read (the rest of a multi-line message). Local formats keep the date, because
 * a time range can cover several days.
 */
export function formatLogLine(line: string, format: LogTime, now = Date.now()): string {
  if (format === "default") return line;
  const m = STAMP.exec(line);
  if (!m) return line;
  const [stamp, day, time, fraction, zone] = m;
  const millis = fraction ? `.${fraction.padEnd(3, "0").slice(0, 3)}` : "";
  const offset = zone === "Z" ? "Z" : `${zone.slice(0, 3)}:${zone.slice(-2)}`;
  const d = new Date(`${day}T${time}${millis}${offset}`);
  if (Number.isNaN(d.getTime())) return line;
  // Padded so the text after it starts in the same column on most lines.
  if (format === "relative") return formatAge(d.getTime(), now).padEnd(8) + line.slice(stamp.length);
  const text =
    format === "utc"
      ? millis
        ? d.toISOString()
        : d.toISOString().replace(".000Z", "Z")
      : `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${localClock(d, format === "12h", millis !== "")}`;
  return text + line.slice(stamp.length);
}
