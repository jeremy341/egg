import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BklitLiveLine } from "./bklit-live-line";

const html = (props: Parameters<typeof BklitLiveLine>[0]) => renderToStaticMarkup(createElement(BklitLiveLine, props));

describe("BklitLiveLine", () => {
  it("draws nothing until there is a reading, and ignores readings that are not numbers", () => {
    expect(html({ readings: [], label: "Requests" })).toBe("");
    expect(html({ readings: [{ at: Number.NaN, value: 1 }, { at: 5, value: Number.NaN }], label: "Requests" })).toBe("");
  });
});
