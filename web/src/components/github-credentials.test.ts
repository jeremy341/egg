import { afterEach, describe, expect, it, vi } from "vitest";
import { readBuildCredentials } from "@/components/github-credentials";

afterEach(() => vi.unstubAllGlobals());

describe("build credential reads", () => {
  it("keeps a failed read distinct from an empty credential list", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Network unavailable")));

    await expect(readBuildCredentials("project-1")).resolves.toEqual({
      status: "error",
      message: "Network unavailable",
    });
  });
});
