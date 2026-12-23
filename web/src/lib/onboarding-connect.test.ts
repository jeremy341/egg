import { describe, expect, it } from "vitest";
import { connectSteps, failureKind, failureSteps, needsHostKeyConfirm } from "@/lib/onboarding-connect";
import { friendlyConnectError } from "@/server/ssh/connection";

const fresh = { failure: null, hostKeyPending: false, openedDashboard: false, connectedBefore: false };

describe("connectSteps", () => {
  it("starts on adding the key, with only the username done", () => {
    expect(connectSteps(fresh)).toEqual(["done", "current", "todo"]);
  });

  it("moves to the test once the dashboard was opened, without claiming the key is in", () => {
    expect(connectSteps({ ...fresh, openedDashboard: true })).toEqual(["done", "todo", "current"]);
  });

  it("ticks step 2 only when the server has let the key in", () => {
    expect(connectSteps({ ...fresh, hostKeyPending: true })).toEqual(["done", "done", "current"]);
    expect(connectSteps({ ...fresh, connectedBefore: true })).toEqual(["done", "done", "current"]);
  });

  it("goes back to step 2 when the key was rejected", () => {
    const failure = friendlyConnectError(new Error("All configured authentication methods failed")).message;
    expect(connectSteps({ ...fresh, failure })).toEqual(["done", "current", "todo"]);
    expect(connectSteps({ ...fresh, failure, connectedBefore: true })).toEqual(["done", "current", "todo"]);
    expect(connectSteps({ ...fresh, failure, openedDashboard: true })).toEqual(["done", "todo", "current"]);
  });

  it("stays on the test for any other failure", () => {
    expect(connectSteps({ ...fresh, failure: "Could not connect to Nest." })).toEqual(["done", "todo", "current"]);
  });
});

describe("failure help", () => {
  it("reads the kind from the messages the server really writes", () => {
    const kindOf = (raw: string) => failureKind(friendlyConnectError(new Error(raw)).message);
    expect(kindOf("All configured authentication methods failed")).toBe("auth");
    expect(kindOf("Timed out while waiting for handshake")).toBe("timeout");
    expect(kindOf("connect ECONNREFUSED 10.0.0.1:22")).toBe("network");
    expect(kindOf("something odd")).toBe("other");
    expect(failureKind("The host key of hackclub.app changed (was a, now b). Nothing was sent.")).toBe("host-key");
  });

  it("gives at least one thing to do for every kind", () => {
    for (const kind of ["auth", "timeout", "network", "host-key", "other"] as const) {
      expect(failureSteps(kind).length).toBeGreaterThan(0);
    }
  });

  it("tells a waiting fingerprint apart from a failure", () => {
    expect(needsHostKeyConfirm("Confirm host key")).toBe(true);
    expect(needsHostKeyConfirm("Could not connect to Nest.")).toBe(false);
    expect(needsHostKeyConfirm(null)).toBe(false);
  });
});
