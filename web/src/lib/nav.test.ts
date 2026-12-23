import { describe, expect, it } from "vitest";
import { findTargets, hasOwnCreateButton, navFor } from "@/lib/nav";

describe("find palette", () => {
  it("keeps the docs pages in the Find palette", () => {
    expect(findTargets([]).some((t) => t.href === "/docs" && t.label === "Docs")).toBe(true);
  });

  it("keeps the keys page in the Find palette", () => {
    expect(findTargets([]).some((t) => t.href === "/keys" && t.label === "Keys")).toBe(true);
  });
});

describe("team nav", () => {
  it("lists Keys after Connect and marks it current on the keys page", () => {
    const labels = navFor("/projects").items.map((i) => i.label);
    expect(labels.slice(-2)).toEqual(["Connect", "Keys"]);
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
  it("lists every project page", () => {
    expect(navFor("/projects/demo").items.map((i) => i.label)).toEqual([
      "Overview",
      "Deployments",
      "Analytics",
      "Files",
      "Terminal",
      "Settings",
    ]);
  });

  it("marks the project pages and links back to the project", () => {
    const ctx = navFor("/projects/demo/settings");
    expect(ctx.items.some((i) => i.href === "/projects/demo/settings" && i.active("/projects/demo/settings"))).toBe(true);
    expect(navFor("/projects/demo/analytics").backHref).toBe("/projects/demo");
  });
});
