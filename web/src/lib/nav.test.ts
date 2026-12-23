import { describe, expect, it } from "vitest";
import { hasOwnCreateButton, navFor } from "@/lib/nav";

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
