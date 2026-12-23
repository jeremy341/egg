import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bklitTokens } from "./bklit-theme";

const charts = __dirname;
const components = path.resolve(charts, "..");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

/** Source with comments removed: an issue number such as (#226) is not a colour. */
function code(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "$1");
}

const isSource = (f: string) => /\.(ts|tsx|css)$/.test(f) && !/\.test\./.test(f);

const app = path.resolve(components, "../app");

// The copied Bklit files, the kit, and every file that puts a chart on a page.
const files = [
  ...walk(path.join(charts, "bklit")).filter(isSource),
  path.join(charts, "bklit-theme.ts"),
  path.join(charts, "bklit-visits.ts"),
  path.join(charts, "bklit-summaries.ts"),
  path.join(charts, "bklit-time.ts"),
  path.join(charts, "bklit-kit.tsx"),
  path.join(charts, "bklit-map.tsx"),
  // The wrappers added with the heatmap, funnel, gauge, sankey, radar, radial and live line charts, and the data rules they use.
  ...[
    "bklit-heatmap.tsx",
    "bklit-heatmap-data.ts",
    "bklit-funnel.tsx",
    "bklit-gauge.tsx",
    "bklit-sankey.tsx",
    "bklit-radar.tsx",
    "bklit-radial.tsx",
    "bklit-live-line.tsx",
    "bklit-chart-data.ts",
  ].map((name) => path.join(charts, name)),
  path.join(components, "analytics-bklit-cards.tsx"),
  path.join(components, "analytics-live.tsx"),
  path.join(components, "resource-chart.tsx"),
  path.join(components, "resource-trend.tsx"),
  path.join(components, "project-resources.tsx"),
  path.join(app, "(marketing)/stats/_components/stats-chart.tsx"),
  path.join(app, "(marketing)/stats/_components/stats-shape-charts.tsx"),
  path.join(app, "(marketing)/stats/_components/runtime-bar.tsx"),
];

describe("Bklit chart variables", () => {
  it("defines every --chart-* variable the copied and wrapper files read", () => {
    const copied = files.filter((f) => f.includes(`${path.sep}bklit${path.sep}`));
    const wrappers = files.filter((f) => !f.includes(`${path.sep}bklit${path.sep}`) && path.dirname(f) === charts);
    const used = new Set<string>();
    for (const f of [...copied, ...wrappers]) {
      for (const m of code(f).matchAll(/var\((--chart-[a-z0-9-]+)/g)) used.add(m[1]);
    }
    expect(used.size).toBeGreaterThan(5);
    expect([...used].filter((v) => !(v in bklitTokens))).toEqual([]);
  });
});
