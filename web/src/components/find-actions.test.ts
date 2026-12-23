import { describe, expect, it } from "vitest";
import { paletteItems, searchPalette } from "./find-actions";

const projects = [
  { slug: "blog", name: "Blog" },
  { slug: "nest-bot", name: "nest-bot" },
];
const items = paletteItems(projects, "light");
const labels = (query: string, pathname = "/projects") =>
  searchPalette(items, query, pathname).map((i) => i.label);

describe("find palette actions", () => {
  it("lists the actions first, each leading to a real page", () => {
    const actions = searchPalette(items, "", "/projects").filter((i) => i.group === "Actions");

    expect(actions.map((i) => [i.label, i.href ?? i.theme])).toEqual([
      ["New project", "/new"],
      ["Connect a server", "/connect"],
      ["Invite a teammate", "/organizations"],
      ["View logs", "/logs"],
      ["Open docs", "/docs"],
      ["Switch to dark theme", "dark"],
    ]);
    expect(searchPalette(items, "", "/projects")[0].label).toBe("New project");
  });

  it("offers the theme that is not showing", () => {
    const theme = paletteItems([], "dark").find((i) => i.theme);

    expect(theme).toMatchObject({ label: "Switch to light theme", theme: "light" });
  });

  it("does not list a page twice under its page name", () => {
    expect(labels("")).not.toContain("Docs");
    expect(labels("")).not.toContain("Logs");
    expect(labels("")).not.toContain("Connect");
    expect(items.filter((i) => i.label === "New project")).toHaveLength(1);
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
  });

  it("shows project actions unasked only for the project being looked at", () => {
    expect(labels("").filter((l) => l.includes(":"))).toEqual([]);
    expect(labels("", "/projects/blog/settings").filter((l) => l.includes(":"))).toEqual([
      "Blog: Deployments",
      "Blog: Analytics",
      "Blog: Files",
      "Blog: Terminal",
      "Blog: Settings",
    ]);
  });

  it("matches every word, in any order", () => {
    expect(labels("term  blog")).toEqual(["Blog: Terminal"]);
    expect(labels("toggle theme")).toEqual(["Switch to dark theme"]);
    expect(labels("zzz")).toEqual([]);
  });

  it("puts a project's own name above an action matched only by a hidden word", () => {
    // "Connect a server" carries the keyword "nest".
    const found = labels("nest");

    expect(found[0]).toBe("nest-bot");
    expect(found).toContain("Connect a server");
  });

  it("keeps each group together", () => {
    for (const query of ["", "e", "nest", "se"]) {
      const groups = searchPalette(items, query, "/projects/blog").map((i) => i.group);
      const runs = groups.filter((group, i) => group !== groups[i - 1]);

      expect(runs).toEqual([...new Set(runs)]);
    }
  });

  it("only navigates or changes the theme", () => {
    for (const item of items) {
      if (item.href) expect(item.href).not.toMatch(/\/api\/|delete|trash|[?#]/);
      else expect(item.id).toBe("action:theme");
    }
  });
});
