import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DOCS_SECTIONS } from "../_data/nav";
import { CONTENT } from "./index";

/** The reference pages in guide-b. */
const PAGES = ["security", "activity", "account", "container", "limits", "selfhost", "troubleshooting", "api"];

function html(id: string): string {
  const Page = CONTENT[id];
  return renderToStaticMarkup(createElement(() => Page()));
}

describe("reference guide pages", () => {
  it("links only to docs pages that exist", () => {
    const known = new Set(DOCS_SECTIONS.map((s) => s.id));
    for (const id of PAGES) {
      const targets = [...html(id).matchAll(/href="\/docs\/([a-z-]+)/g)].map((m) => m[1]);
      expect(targets.filter((t) => !known.has(t)), id).toEqual([]);
    }
  });
});
