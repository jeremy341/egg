import { describe, expect, it } from "vitest";
import { writeActions } from "@/components/deployment-actions";

const deployment = {
  id: "d1234567890",
  projectSlug: "recipe-api",
  env: "production" as const,
  rawState: "ready",
  isCurrent: false,
  cleanedUp: false,
};

describe("the deployment action list", () => {
  it("offers an owner or developer every write in order", () => {
    expect(writeActions(true, deployment)).toEqual(["redeploy", "rollback"]);
    expect(writeActions(true, { ...deployment, rawState: "building" })).toEqual(["redeploy", "cancel"]);
    expect(writeActions(true, { ...deployment, isCurrent: true })).toEqual(["redeploy"]);
  });

  it("offers a viewer none, because the server refuses them all", () => {
    expect(writeActions(false, deployment)).toEqual([]);
  });
});
