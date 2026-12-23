import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ActivityHeatmap } from "@/components/activity-heatmap";
import { buildHeatmap } from "@/lib/heatmap";

// 2026-11-24 15:30 UTC
const NOW = Date.UTC(2026, 10, 24, 15, 30);

function render(counts: Record<string, number>) {
  return renderToStaticMarkup(
    createElement(ActivityHeatmap, {
      id: "t",
      title: "Activity",
      scope: "project",
      heatmap: buildHeatmap(counts, NOW),
      caption: "Per UTC day.",
    })
  );
}

describe("ActivityHeatmap", () => {
  it("draws one cell per day in the window", () => {
    const html = render({});
    expect(html.match(/title="[0-9-]+: \d+ events?"/g)).toHaveLength(365);
  });

  it("hides the grid from assistive technology and lists active days in a visually hidden list", () => {
    const html = render({ "2026-11-24": 3, "2026-11-20": 1 });
    expect(html).toMatch(/<div aria-hidden="true" class="grid/);
    expect(html).toMatch(/<div class="sr-only">/);
    expect(html).toContain("<li>2026-11-20: 1 event, medium activity</li>");
    expect(html).toContain("<li>2026-11-24: 3 events, highest activity</li>");
  });

});
