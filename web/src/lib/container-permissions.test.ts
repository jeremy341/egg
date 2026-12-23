import { describe, expect, it } from "vitest";
import {
  DEFAULT_PERMISSIONS,
  needsFreshSignIn,
  normalizePermissions,
  permissionsOrDefault,
  typedConfirmFor,
} from "@/lib/container-permissions";

describe("typedConfirmFor", () => {
  const sam = typedConfirmFor("sam-r");

  it("matches only the trimmed, case-sensitive full server name", () => {
    expect(sam.matches("sam-r")).toBe(true);
    expect(sam.matches("  sam-r")).toBe(true);
    expect(sam.matches("\tsam-r\n")).toBe(true);
    expect(sam.matches("Sam-R")).toBe(false);
    expect(sam.matches("")).toBe(false);
    expect(sam.matches("   ")).toBe(false);
    expect(sam.matches("sam")).toBe(false);
    expect(sam.matches("sam-r2")).toBe(false);
    expect(sam.matches("sam-r.hackclub.app")).toBe(false);
    const padded = typedConfirmFor("  sam-r ");
    expect(padded.expected).toBe("sam-r");
    expect(padded.matches("sam-r")).toBe(true);
    expect(typedConfirmFor("").matches("")).toBe(false);
    expect(typedConfirmFor("   ").matches("  ")).toBe(false);
  });
});

describe("normalizePermissions", () => {
  it("returns the defaults for nothing", () => {
    expect(normalizePermissions(undefined)).toEqual(DEFAULT_PERMISSIONS);
    expect(normalizePermissions(null)).toEqual(DEFAULT_PERMISSIONS);
    expect(normalizePermissions("yes")).toEqual(DEFAULT_PERMISSIONS);
  });

  it("keeps real booleans and defaults the rest", () => {
    expect(normalizePermissions({ terminal: true })).toEqual({
      terminal: true,
      fileWrites: false,
      orphanRemoval: false,
    });
    expect(normalizePermissions({ fileWrites: true })).toEqual({
      terminal: false,
      fileWrites: true,
      orphanRemoval: false,
    });
    expect(normalizePermissions({ fileWrites: false, orphanRemoval: false })).toEqual({
      terminal: false,
      fileWrites: false,
      orphanRemoval: false,
    });
  });

  it("does not treat truthy values as on", () => {
    expect(normalizePermissions({ terminal: 1, fileWrites: "false", orphanRemoval: 0 })).toEqual(DEFAULT_PERMISSIONS);
  });
});

describe("permissionsOrDefault", () => {
  it("falls back to the defaults when the load fails", async () => {
    await expect(
      permissionsOrDefault(async () => {
        throw new Error("down");
      })
    ).resolves.toEqual(DEFAULT_PERMISSIONS);
  });
});

describe("defaults and sign-in", () => {
  it("asks for the typed Nest username for the terminal and for file changes, not for leftovers", () => {
    expect(needsFreshSignIn("terminal")).toBe(true);
    expect(needsFreshSignIn("fileWrites")).toBe(true);
    expect(needsFreshSignIn("orphanRemoval")).toBe(false);
  });
});
