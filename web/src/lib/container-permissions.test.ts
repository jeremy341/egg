import { describe, expect, it } from "vitest";
import {
  DEFAULT_PERMISSIONS,
  needsFreshSignIn,
  normalizePermissions,
  permissionsOrDefault,
  rememberPermissionRequest,
  takePermissionRequest,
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

describe("resuming a switch after signing in again", () => {
  const memory = () => {
    const items = new Map<string, string>();
    return {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => void items.set(k, v),
      removeItem: (k: string) => void items.delete(k),
    };
  };

  it("applies nothing for an address this tab never asked for", () => {
    expect(takePermissionRequest(memory(), "s1", "terminal", 1_000)).toBe(false);
  });

  it("applies the asked switch on that server once", () => {
    const store = memory();
    rememberPermissionRequest(store, "s1", "terminal", 1_000);
    expect(takePermissionRequest(store, "s2", "terminal", 2_000)).toBe(false);
    expect(takePermissionRequest(store, "s1", "fileWrites", 2_000)).toBe(false);
    expect(takePermissionRequest(store, "s1", "terminal", 2_000)).toBe(true);
    expect(takePermissionRequest(store, "s1", "terminal", 2_000)).toBe(false);
  });

  it("forgets a request that was never finished", () => {
    const store = memory();
    rememberPermissionRequest(store, "s1", "terminal", 1_000);
    expect(takePermissionRequest(store, "s1", "terminal", 1_000 + 11 * 60_000)).toBe(false);
  });
});
