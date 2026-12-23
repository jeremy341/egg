import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BklitSankey } from "./bklit-sankey";

const nodes = [
  { id: "a", label: "Ads" },
  { id: "b", label: "Landing" },
  { id: "c", label: "Bought" },
];
const flows = [
  { from: "a", to: "b", value: 40 },
  { from: "b", to: "c", value: 10 },
];
const html = (props: Parameters<typeof BklitSankey>[0]) => renderToStaticMarkup(createElement(BklitSankey, props));

describe("BklitSankey", () => {
  it("says why instead of throwing when the flows cannot be laid out", () => {
    const circle = html({ nodes, flows: [...flows, { from: "c", to: "a", value: 1 }] });
    expect(circle).toContain("cannot be drawn");
    expect(circle).toContain("circle");
    expect(circle).not.toContain("aspect-ratio");
    expect(html({ nodes, flows: [{ from: "a", to: "zzz", value: 1 }] })).toContain("not in the list");
    expect(html({ nodes, flows: [] })).toContain("no flows");
  });
});
