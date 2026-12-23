import { describe, expect, it } from "vitest";
import { terminalSessionCheckFailure } from "./terminal-session-state";

describe("terminal session lookup failures", () => {
  it("keeps unexpected lookup errors visible", () => {
    expect(terminalSessionCheckFailure(new Error("Gateway unavailable"))).toEqual({
      kind: "error",
      message: "Gateway unavailable",
    });
  });

  it("treats disabled terminal access as an off state", () => {
    expect(terminalSessionCheckFailure(new Error("Terminal turned off by owner"))).toEqual({
      kind: "off",
    });
  });

  it("gives non-Error failures a useful message", () => {
    expect(terminalSessionCheckFailure("failure")).toEqual({
      kind: "error",
      message: "Could not check for an open terminal.",
    });
  });
});
