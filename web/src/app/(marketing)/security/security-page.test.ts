import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import SecurityPage from "./page";

const html = renderToStaticMarkup(createElement(SecurityPage));

/** The ids the page's sections carry, in page order. */
const sectionIds = [...html.matchAll(/<section id="([a-z]+)"/g)].map((m) => m[1]);

describe("security page layout", () => {
  it("links every sentence of the short version to a section that exists", () => {
    const short = /<section id="short"[\s\S]*?<\/section>/.exec(html)![0];
    const links = [...short.matchAll(/href="#([a-z]+)"/g)].map((m) => m[1]);
    expect(links).toHaveLength(8);
    for (const id of links) expect(sectionIds).toContain(id);
  });
});
