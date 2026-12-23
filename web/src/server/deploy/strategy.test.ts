import { describe, expect, it } from "vitest";
import { DEPLOY_STRATEGIES, strategyRefusal } from "@/server/deploy/strategy";

describe("deploy strategies", () => {
  it("allows every strategy for an app without a volume", () => {
    for (const strategy of DEPLOY_STRATEGIES) {
      expect(strategyRefusal({ strategy, hasVolume: false })).toBeNull();
    }
  });

  it("allows recreate for an app with a volume", () => {
    expect(strategyRefusal({ strategy: "recreate", hasVolume: true })).toBeNull();
  });

  it("refuses rolling and blue/green for an app with a volume", () => {
    for (const strategy of ["rolling", "blue_green"] as const) {
      expect(strategyRefusal({ strategy, hasVolume: true })).not.toBeNull();
    }
  });
});
