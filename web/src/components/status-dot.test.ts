import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StatusDot } from "@/components/status-dot";

describe("StatusDot labels", () => {
  it("only drops the visible word when the caller says the mark is icon-only", () => {
    const html = renderToStaticMarkup(createElement(StatusDot, { state: "ready", iconOnly: true }));
    expect(html).toContain('<span class="sr-only">Ready</span>');
  });

  it("keeps the deprecated showLabel=false working as icon-only", () => {
    const html = renderToStaticMarkup(createElement(StatusDot, { state: "ready", showLabel: false }));
    expect(html).toContain('<span class="sr-only">Ready</span>');
  });
});
