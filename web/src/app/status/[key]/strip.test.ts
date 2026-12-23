import { describe, expect, it } from "vitest";
import { dayLabel, minutes } from "./strip";

describe("status strip formatting", () => {
  it("labels the day in UTC", () => {
    expect(dayLabel("2026-11-05")).toBe("Nov 5");
  });

  it("formats minutes", () => {
    expect(minutes(45)).toBe("45 min");
    expect(minutes(120)).toBe("2 h");
    expect(minutes(200)).toBe("3 h 20 min");
  });
});
