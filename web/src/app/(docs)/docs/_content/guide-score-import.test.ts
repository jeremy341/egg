import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DOCS_SECTIONS } from "../_data/nav";
import { CONTENT } from "./index";

function html(id: string): string {
  const Page = CONTENT[id];
  return renderToStaticMarkup(createElement(() => Page()));
}

describe("Score import guide", () => {
  const out = html("score-import");

  it("links only to existing docs pages", () => {
    const known = new Set(DOCS_SECTIONS.map((section) => section.id));
    const targets = [...out.matchAll(/href="\/docs\/([a-z-]+)/g)].map((match) => match[1]);
    expect(targets.filter((target) => !known.has(target))).toEqual([]);
  });
});
