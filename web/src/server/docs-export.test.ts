import { beforeAll, describe, expect, it } from "vitest";
import { DOCS_NAV, DOCS_SECTIONS } from "@/app/(docs)/docs/_data/nav";
import { buildDocsMarkdown, buildLlmsTxt, docsMarkdownPath } from "@/server/docs-export";

describe("docs Markdown export", () => {
  // The first export compiles react-dom/server and every docs page, well over a minute on a busy
  // machine. Paid here, so it does not count against whichever test runs first and the ones after it.
  beforeAll(async () => {
    await buildDocsMarkdown("api");
  }, 300_000);

  it("renders the in-app React content as Markdown with headings and code blocks", async () => {
    const markdown = await buildDocsMarkdown("api");
    expect(markdown).not.toBeNull();
    expect(markdown).toMatch(/^# /m);
    expect(markdown).toMatch(/^## /m);
    expect(markdown).toMatch(/^```/m);
  });

  it("maps every navigation page and lists each live Markdown URL once", async () => {
    const index = buildLlmsTxt();
    const navSections = DOCS_NAV.flatMap((group) => group.sections);
    const linkedPaths = [...index.matchAll(/\]\((\/api\/docs\/[^)]+\/md)\)/g)].map((match) => match[1]);

    expect(DOCS_SECTIONS.map((section) => section.id)).toEqual(navSections.map((section) => section.id));
    expect(linkedPaths).toHaveLength(navSections.length);
    expect(new Set(linkedPaths).size).toBe(navSections.length);

    for (const section of navSections) {
      expect(await buildDocsMarkdown(section.id), section.id).not.toBeNull();
      expect(linkedPaths).toContain(docsMarkdownPath(section.id));
    }
  });

  it("advertises Egg's generated API and live MCP tool discovery routes", () => {
    const index = buildLlmsTxt();
    expect(index).toContain("/api/v1/openapi.json");
    expect(index).toContain("/api/mcp");
    expect(index).toContain("tools/list");
  });

  it("returns null for an unknown slug", async () => {
    expect(await buildDocsMarkdown("does-not-exist")).toBeNull();
  });
});
