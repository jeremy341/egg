import { describe, expect, it } from "vitest";
import { loginErrorMessage } from "@/lib/login-errors";

describe("loginErrorMessage", () => {
  it("falls back for an unknown code, including ones that are object property names", () => {
    expect(loginErrorMessage("constructor")).toBe(loginErrorMessage("nope"));
    expect(loginErrorMessage("__proto__")).toBe(loginErrorMessage("nope"));
  });
});
