import { describe, expect, it } from "vitest";
import { DOCS_NAV, DOCS_SECTIONS } from "@/app/(docs)/docs/_data/nav";
import { SUMMARIES } from "@/app/(docs)/docs/_data/summaries";
import { buildDocsMarkdown, buildLlmsTxt, docsMarkdownPath } from "@/server/docs-export";

describe("docs Markdown export", () => {
  it("renders headings and code blocks from the in-app React content", () => {
    const markdown = buildDocsMarkdown("api");
    expect(markdown).not.toBeNull();
    expect(markdown).toContain("# Access tokens and the API");
    expect(markdown).toContain("## Making a token");
    expect(markdown).toMatch(/^```/m);
    expect(markdown).toContain("Authorization: Bearer");
  });

  it("maps every navigation page and lists each live Markdown URL once", () => {
    const index = buildLlmsTxt();
    const navSections = DOCS_NAV.flatMap((group) => group.sections);
    const linkedPaths = [...index.matchAll(/\]\((\/api\/docs\/[^)]+\/md)\)/g)].map((match) => match[1]);

    expect(DOCS_SECTIONS.map((section) => section.id)).toEqual(navSections.map((section) => section.id));
    expect(linkedPaths).toHaveLength(navSections.length);
    expect(new Set(linkedPaths).size).toBe(navSections.length);

    for (const section of navSections) {
      expect(buildDocsMarkdown(section.id), section.id).not.toBeNull();
      expect(index).toContain("[" + section.title + "](" + docsMarkdownPath(section.id) + "): " + SUMMARIES[section.id]);
      expect(linkedPaths).toContain(docsMarkdownPath(section.id));
    }
  });

  it("advertises Egg's generated API and live MCP tool discovery routes", () => {
    const index = buildLlmsTxt();
    expect(index).toContain("/api/v1/openapi.json");
    expect(index).toContain("/api/mcp");
    expect(index).toContain("tools/list");
  });

  it("returns null for an unknown slug", () => {
    expect(buildDocsMarkdown("does-not-exist")).toBeNull();
  });
});
