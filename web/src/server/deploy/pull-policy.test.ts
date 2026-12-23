import { describe, expect, it } from "vitest";
import { pullFlagFor } from "@/server/deploy/pull-policy";

describe("pull policy", () => {
  it("maps each policy to its docker run flag", () => {
    expect(pullFlagFor("auto")).toBe("--pull=missing");
    expect(pullFlagFor("always")).toBe("--pull=always");
    expect(pullFlagFor("cached")).toBe("--pull=never");
  });
});
