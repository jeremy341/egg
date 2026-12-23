import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BklitRadial } from "./bklit-radial";

const html = (props: Parameters<typeof BklitRadial>[0]) => renderToStaticMarkup(createElement(BklitRadial, props));

describe("BklitRadial", () => {
  it("draws nothing when no hour has a reading", () => {
    expect(html({ hours: [] })).toBe("");
    expect(html({ hours: [{ hour: 3, value: null }] })).toBe("");
    expect(html({ hours: [{ hour: 30, value: 4 }] })).toBe("");
  });
});
