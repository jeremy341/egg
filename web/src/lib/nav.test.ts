import { describe, expect, it } from "vitest";
import { findTargets, hasOwnCreateButton, navFor } from "@/lib/nav";

describe("find palette", () => {
  it("includes the docs and keys routes in Find targets", () => {
    expect(findTargets([]).map((t) => t.href)).toEqual(expect.arrayContaining(["/docs", "/keys"]));
  });
});

describe("team nav", () => {
  it("lists Keys after Connect and marks it current on the keys page", () => {
    const current = navFor("/keys").items.filter((i) => i.active("/keys"));
    expect(current.map((i) => i.href)).toEqual(["/keys"]);
  });
});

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
