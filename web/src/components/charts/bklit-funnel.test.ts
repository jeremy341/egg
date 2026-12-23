import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BklitFunnel } from "./bklit-funnel";

const html = (props: Parameters<typeof BklitFunnel>[0]) => renderToStaticMarkup(createElement(BklitFunnel, props));

describe("BklitFunnel", () => {
  it("draws nothing when the steps cannot be shown against the first", () => {
    expect(html({ steps: [] })).toBe("");
    expect(html({ steps: [{ label: "A", value: 0 }, { label: "B", value: 0 }] })).toBe("");
    expect(html({ steps: [{ label: "A", value: 3 }, { label: "A", value: 1 }] })).toBe("");
  });
});
