import { describe, expect, it } from "vitest";
import { disabledReason, writeActions } from "@/components/deployment-actions";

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
    expect(writeActions(true, { ...deployment, isCurrent: true })).toEqual(["redeploy"]);
    expect(writeActions(true, { ...deployment, isCurrent: true, canReapply: true })).toEqual(["redeploy", "rollback"]);
    expect(writeActions(true, { ...deployment, rawState: "building" })).toEqual(["redeploy", "cancel"]);
    expect(writeActions(true, { ...deployment, isCurrent: true })).toEqual(["redeploy"]);
  });

  it("offers a viewer none, because the server refuses them all", () => {
    expect(writeActions(false, deployment)).toEqual([]);
  });

  it("switches production redeploys and rollbacks off, with the reason, while the app is stopped", () => {
    const stopped = { ...deployment, appStopped: true };
    expect(disabledReason("redeploy", stopped)).toContain("Press Start");
    expect(disabledReason("rollback", stopped)).toContain("Press Start");
    expect(disabledReason("cancel", stopped)).toBeNull();
    expect(disabledReason("redeploy", deployment)).toBeNull();
    // A preview runs as its own service, so it stays available.
    expect(disabledReason("redeploy", { ...stopped, env: "preview" })).toBeNull();
  });
});
