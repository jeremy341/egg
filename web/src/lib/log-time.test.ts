import { describe, expect, it } from "vitest";
import { formatAge, formatBuildTime, formatLogLine, logStamp } from "@/lib/log-time";

// Built from local parts, so what the local formats print does not depend on the machine's zone.
const afternoon = new Date(2026, 10, 5, 14, 3, 9, 7);
const midnight = new Date(2026, 10, 5, 0, 0, 1, 0);

/** The journal's short-iso stamp for an instant, in UTC. */
const journal = (d: Date) => `${d.toISOString().slice(0, 19)}+0000`;

describe("build log times", () => {
  it("keeps the old local 24 hour form by default, and offers 12 hour", () => {
    expect(formatBuildTime(afternoon.toISOString(), "default")).toBe("14:03:09.007");
    expect(formatBuildTime(afternoon.toISOString(), "24h")).toBe("14:03:09.007");
    expect(formatBuildTime(afternoon.toISOString(), "12h")).toBe("02:03:09.007 PM");
    expect(formatBuildTime(midnight.toISOString(), "12h")).toBe("12:00:01.000 AM");
  });
  it("writes ISO UTC, and leaves a value that is not a time alone", () => {
    expect(formatBuildTime("2026-11-05T10:00:03.250+02:00", "utc")).toBe("2026-11-05T08:00:03.250Z");
    expect(formatBuildTime("soon", "utc")).toBe("soon");
  });
});

describe("runtime log lines", () => {
  const rest = " host app[12]: started at 2026-01-01T00:00:00Z";

  it("is the server's line by default", () => {
    const line = `${journal(afternoon)}${rest}`;
    expect(formatLogLine(line, "default")).toBe(line);
  });
  it("rewrites only the leading timestamp, keeping the date in local forms", () => {
    expect(formatLogLine(`${journal(afternoon)}${rest}`, "24h")).toBe(`2026-11-05 14:03:09${rest}`);
    expect(formatLogLine(`${journal(afternoon)}${rest}`, "12h")).toBe(`2026-11-05 02:03:09 PM${rest}`);
  });
  it("converts any named zone to UTC, keeping a fraction of a second", () => {
    expect(formatLogLine("2026-11-05T10:00:03+0200 host x", "utc")).toBe("2026-11-05T08:00:03Z host x");
    expect(formatLogLine("2026-11-05 10:00:03,5-05:30 host x", "utc")).toBe("2026-11-05T15:30:03.500Z host x");
    expect(formatLogLine("2026-11-05T10:00:03Z host x", "utc")).toBe("2026-11-05T10:00:03Z host x");
  });
  it.each([
    "    at main (/app/index.js:1:2)",
    "Nov 05 10:00:03 host app[12]: no year and no zone",
    "2026-11-05T10:00:03 host app: no zone",
    "2026-99-99T10:00:03Z not a date",
    "took 2026-11-05T10:00:03Z in the middle",
    "",
  ])("leaves %j as it is", (line) => {
    expect(formatLogLine(line, "utc")).toBe(line);
    expect(formatLogLine(line, "24h")).toBe(line);
  });
});

describe("relative log times", () => {
  const now = Date.parse("2026-11-05T12:00:00.000Z");
  const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();

  it("says how long ago in one unit, rounding down", () => {
    const ages = [0, 1, 59, 60, 3599, 3600, 86_399, 86_400, 9 * 86_400].map((s) => formatAge(now - s * 1000, now));
    expect(ages).toEqual(["now", "1s ago", "59s ago", "1m ago", "59m ago", "1h ago", "23h ago", "1d ago", "9d ago"]);
    expect(formatAge(now + 5000, now)).toBe("now");
  });
  it("replaces the stamp of a build or runtime line, and nothing else", () => {
    expect(formatBuildTime(ago(120), "relative", now)).toBe("2m ago");
    expect(formatBuildTime("soon", "relative", now)).toBe("soon");
    expect(formatLogLine("2026-11-05T13:00:00+0100 host app: up", "relative", now)).toBe("now      host app: up");
    expect(formatLogLine("2026-11-05T11:58:00Z host app: up", "relative", now)).toBe("2m ago   host app: up");
    expect(formatLogLine("    at main (/app/index.js:1:2)", "relative", now)).toBe("    at main (/app/index.js:1:2)");
    expect(logStamp("2026-11-05T11:58:00Z host app: up")).toBe("2026-11-05T11:58:00Z");
    expect(logStamp("no stamp here")).toBeNull();
  });
});
