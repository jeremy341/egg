import { describe, expect, it } from "vitest";
import { wouldBlankStoredValue } from "@/lib/env-values";

const stored = [{ key: "API_KEY", target: "all" }];

describe("wouldBlankStoredValue", () => {
  it("catches an empty value over a stored name and target", () => {
    expect(wouldBlankStoredValue(stored, "API_KEY", "all", "")).toBe(true);
    expect(wouldBlankStoredValue(stored, " API_KEY ", "all", "")).toBe(true);
  });

  it("allows a new value, a new name and another target", () => {
    expect(wouldBlankStoredValue(stored, "API_KEY", "all", "secret")).toBe(false);
    expect(wouldBlankStoredValue(stored, "EMPTY_ON_PURPOSE", "all", "")).toBe(false);
    expect(wouldBlankStoredValue(stored, "API_KEY", "preview", "")).toBe(false);
  });
});
