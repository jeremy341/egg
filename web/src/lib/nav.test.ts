import { describe, expect, it } from "vitest";
import { findTargets, hasOwnCreateButton, navFor } from "@/lib/nav";

describe("create button", () => {
  it("is left to the Projects page, which has its own New project button", () => {
    expect(hasOwnCreateButton("/projects")).toBe(true);
    expect(hasOwnCreateButton("/deployments")).toBe(false);
    expect(hasOwnCreateButton("/projects/demo")).toBe(false);
  });
});

describe("project nav", () => {
  it("marks the project pages and links back to the project", () => {
    const ctx = navFor("/projects/demo/settings");
    expect(ctx.items.some((i) => i.href === "/projects/demo/settings" && i.active("/projects/demo/settings"))).toBe(true);
    expect(navFor("/projects/demo/analytics").backHref).toBe("/projects/demo");
  });
});

describe("templates", () => {
  it("is a team page in the sidebar and in Find", () => {
    const ctx = navFor("/templates");
    expect(ctx.title).toBe("Templates");
    expect(ctx.backHref).toBe("/projects");
    expect(ctx.items.filter((i) => i.active("/templates")).map((i) => i.href)).toEqual(["/templates"]);
    expect(findTargets([]).some((t) => t.href === "/templates" && t.label === "Templates")).toBe(true);
  });
});
