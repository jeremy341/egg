import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DOCS_SECTIONS } from "../_data/nav";
import { CONTENT } from "./index";

const BANNED = /powerful|seamless|effortless|unlock|supercharge|journey|elevate|built for|revolutioni[sz]e|streamline/i;

function html(id: string): string {
  const Page = CONTENT[id];
  return renderToStaticMarkup(createElement(() => Page()));
}

describe("Score import guide", () => {
  const out = html("score-import");

  it("has the steps, limits, failure cases and worked example", () => {
    for (const id of ["score-import-h", "score-import-steps", "score-import-limits", "score-import-wrong", "score-import-example"]) {
      expect(out).toContain('id="' + id + '"');
    }
    expect(out).toContain("Why it works this way");
    expect(out).toContain("In the code:");
  });

  it("describes the import response and the fields Egg refuses", () => {
    for (const phrase of [
      "POST /api/v1/projects/import-score",
      "scoreYaml",
      "serverId",
      "repoUrl",
      "composeYaml",
      "composeFilePath",
      "Database resources",
      "Annotations",
      "custom hosts",
      "UDP",
      "command or args overrides",
      "does not edit your repository",
    ]) {
      expect(out, phrase).toContain(phrase);
    }
  });

  it("uses unique heading ids and links only to existing docs pages", () => {
    const ids = [...out.matchAll(/<h[1-6][^>]*\sid="([^"]+)"/g)].map((match) => match[1]);
    expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([]);
    const known = new Set(DOCS_SECTIONS.map((section) => section.id));
    const targets = [...out.matchAll(/href="\/docs\/([a-z-]+)/g)].map((match) => match[1]);
    expect(targets.filter((target) => !known.has(target))).toEqual([]);
  });

  it("uses the guide voice", () => {
    expect(out).not.toMatch(/[–—]/);
    expect(out).not.toMatch(BANNED);
    expect(out).not.toContain("Nest Deploy");
  });
});
