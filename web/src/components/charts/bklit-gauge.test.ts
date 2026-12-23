import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BklitGauge } from "./bklit-gauge";

const html = (props: Parameters<typeof BklitGauge>[0]) => renderToStaticMarkup(createElement(BklitGauge, props));

describe("BklitGauge", () => {
  it("draws nothing for a value or a scale that is not a number or a range", () => {
    expect(html({ value: Number.NaN, label: "CPU" })).toBe("");
    expect(html({ value: 5, min: 10, max: 10, label: "CPU" })).toBe("");
  });
});
