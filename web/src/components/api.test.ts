import { describe, expect, it } from "vitest";
import { apiErrorCode } from "@/components/api";

describe("API error codes", () => {
  it("reads string codes from API errors only", () => {
    expect(apiErrorCode(Object.assign(new Error("Sign in again."), { code: "reauth_required" }))).toBe("reauth_required");
    expect(apiErrorCode(Object.assign(new Error("Unknown error."), { code: 409 }))).toBeUndefined();
    expect(apiErrorCode({ code: "confirm_orphans" })).toBeUndefined();
  });
});
