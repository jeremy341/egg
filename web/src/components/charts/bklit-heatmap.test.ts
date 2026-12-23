import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BklitHeatmap } from "./bklit-heatmap";

const calendar = [
  { day: "2026-11-12", count: 3 },
  { day: "2026-11-13", count: 0 },
  { day: "2026-11-14", count: null },
];

const html = (props: Parameters<typeof BklitHeatmap>[0]) => renderToStaticMarkup(createElement(BklitHeatmap, props));

describe("BklitHeatmap", () => {
  it("can leave the key out", () => {
    expect(html({ variant: "calendar", days: calendar, legend: false })).not.toContain("Less");
  });

  it("draws nothing when there is no day or no cell to draw", () => {
    expect(html({ variant: "calendar", days: [] })).toBe("");
    expect(html({ variant: "calendar", days: [{ day: "not a day", count: 1 }] })).toBe("");
    expect(html({ variant: "weekday-hour", cells: [] })).toBe("");
    expect(html({ variant: "weekday-hour", cells: [{ weekday: 9, hour: 9, count: 1 }] })).toBe("");
  });
});
