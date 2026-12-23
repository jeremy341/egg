import { describe, expect, it } from "vitest";
import {
  DEFAULT_PERMISSIONS,
  PERMISSION_KEYS,
  needsFreshSignIn,
  normalizePermissions,
  permissionsOrDefault,
  typedConfirmFor,
} from "@/lib/container-permissions";

describe("typedConfirmFor", () => {
  const sam = typedConfirmFor("sam-r");

  it("accepts the exact name", () => {
    expect(sam.matches("sam-r")).toBe(true);
  });

  it("ignores spaces and line breaks around what was typed", () => {
    expect(sam.matches("  sam-r")).toBe(true);
    expect(sam.matches("sam-r  ")).toBe(true);
    expect(sam.matches("\tsam-r\n")).toBe(true);
  });

  it("is case sensitive", () => {
    expect(sam.matches("Sam-R")).toBe(false);
    expect(sam.matches("SAM-R")).toBe(false);
  });

  it("rejects anything that is not the whole name", () => {
    expect(sam.matches("")).toBe(false);
    expect(sam.matches("   ")).toBe(false);
    expect(sam.matches("sam")).toBe(false);
    expect(sam.matches("sam-r2")).toBe(false);
    expect(sam.matches("sam-rr")).toBe(false);
    expect(sam.matches("sam r")).toBe(false);
    expect(sam.matches("sa m-r")).toBe(false);
  });

  it("does not accept the hostname for the username", () => {
    expect(sam.matches("sam-r.hackclub.app")).toBe(false);
  });

  it("trims the expected name too", () => {
    const padded = typedConfirmFor("  sam-r ");
    expect(padded.expected).toBe("sam-r");
    expect(padded.matches("sam-r")).toBe(true);
  });

  it("never matches when there is no server name", () => {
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
  it("returns the loaded permissions", async () => {
    await expect(permissionsOrDefault(async () => ({ terminal: true, fileWrites: false, orphanRemoval: true }))).resolves.toEqual({
      terminal: true,
      fileWrites: false,
      orphanRemoval: true,
    });
  });

  it("falls back to the defaults when the load fails", async () => {
    await expect(
      permissionsOrDefault(async () => {
        throw new Error("down");
      })
    ).resolves.toEqual(DEFAULT_PERMISSIONS);
  });
});

describe("defaults and sign-in", () => {
  it("defaults every switch off", () => {
    expect(DEFAULT_PERMISSIONS).toEqual({ terminal: false, fileWrites: false, orphanRemoval: false });
    for (const key of PERMISSION_KEYS) expect(DEFAULT_PERMISSIONS[key]).toBe(false);
  });

  it("asks for the typed Nest username for the terminal and for file changes, not for leftovers", () => {
    expect(needsFreshSignIn("terminal")).toBe(true);
    expect(needsFreshSignIn("fileWrites")).toBe(true);
    expect(needsFreshSignIn("orphanRemoval")).toBe(false);
  });
});
