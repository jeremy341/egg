import { describe, expect, it } from "vitest";
import { buildFrame, formatDeploymentAge, formatProjectRow, statusColor, truncate } from "../egg-ui-lib.mjs";

const stripAnsi = (value: string) => value.replace(/\u001b\[[0-9;]*m/g, "");
const length = (value: string) => Array.from(stripAnsi(value)).length;

describe("egg-ui-lib", () => {
  it("formats project rows at wide and narrow widths", () => {
    const now = Date.parse("2026-05-04T12:00:00.000Z");
    const project = {
      name: "Garden API",
      slug: "garden-api",
      monitor: "up",
      latestDeployment: { createdAt: "2026-05-04T10:00:00.000Z" },
    };

    const wide = formatProjectRow(project, 72, now);
    expect(length(wide)).toBe(72);
    expect(stripAnsi(wide)).toContain("Garden API");
    expect(stripAnsi(wide)).toContain("garden-api");
    expect(stripAnsi(wide)).toContain("UP");
    expect(stripAnsi(wide)).toContain("2h ago");

    const narrow = formatProjectRow({ ...project, name: "A very long garden application", slug: "garden-api" }, 24, now);
    expect(length(narrow)).toBe(24);
    expect(stripAnsi(narrow)).toContain("…");
    expect(stripAnsi(narrow)).toContain("UP");
  });

  it("maps monitor states to green, red, and gray ANSI colors", () => {
    expect(statusColor("up")).toBe("\u001b[32m");
    expect(statusColor("down")).toBe("\u001b[31m");
    expect(statusColor("unknown")).toBe("\u001b[90m");
    expect(statusColor("unexpected")).toBe("\u001b[90m");
  });

  it("truncates with a single ellipsis", () => {
    expect(truncate("deployment-name", 8)).toBe("deploym…");
    expect(truncate("anything", 1)).toBe("…");
    expect(truncate("short", 10)).toBe("short");
  });

  it("builds a frame with its header, project rows, and selection marker", () => {
    const frame = stripAnsi(buildFrame(
      [
        { name: "First project", slug: "first", monitor: "down", latestDeployment: null },
        { name: "Second project", slug: "second", monitor: "up", latestDeployment: null },
      ],
      1,
      80,
      10,
      { baseUrl: "https://egg.example", userHint: "Ada" },
    ));

    expect(frame).toContain("EGG UI");
    expect(frame).toContain("https://egg.example");
    expect(frame).toContain("Connected as Ada");
    expect(frame).toContain("NAME  SLUG  MONITOR  LAST DEPLOY");
    expect(frame).toContain("First project");
    expect(frame).toContain("> Second project");
  });

  it("formats deployment ages in compact time units", () => {
    const now = Date.parse("2026-05-04T12:00:00.000Z");
    expect(formatDeploymentAge(null, now)).toBe("never");
    expect(formatDeploymentAge("2026-05-04T11:59:30.000Z", now)).toBe("just now");
    expect(formatDeploymentAge("2026-05-04T11:30:00.000Z", now)).toBe("30m ago");
    expect(formatDeploymentAge("2026-05-04T09:00:00.000Z", now)).toBe("3h ago");
    expect(formatDeploymentAge("2026-05-02T12:00:00.000Z", now)).toBe("2d ago");
    expect(formatDeploymentAge("2026-04-04T12:00:00.000Z", now)).toBe("4w ago");
    expect(formatDeploymentAge("2025-05-04T12:00:00.000Z", now)).toBe("1y ago");
    expect(formatDeploymentAge("invalid", now)).toBe("unknown");
  });
});
