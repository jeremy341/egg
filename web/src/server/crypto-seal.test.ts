import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resetConfigForTests } from "@/server/config";
import { open, seal } from "@/server/crypto";

beforeAll(() => {
  vi.stubEnv("APP_SECRET", "crypto-seal-test-secret-at-least-32-characters");
  resetConfigForTests();
});

afterAll(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

describe("open", () => {
  it("opens what seal made", () => {
    expect(open(seal("value", "ctx"), "ctx")).toBe("value");
    expect(open(seal("", "ctx"), "ctx")).toBe("");
  });

  it("refuses a shortened authentication tag", () => {
    const [version, iv, tag, ct] = seal("value", "ctx").split(".");
    const short = Buffer.from(tag, "base64url").subarray(0, 4).toString("base64url");
    expect(() => open([version, iv, short, ct].join("."), "ctx")).toThrow();
  });
});
