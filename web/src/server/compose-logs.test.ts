import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ script: "" }));
vi.mock("@/server/servers", () => ({
  withServerSession: async (_server: unknown, work: (session: unknown) => unknown) =>
    work({ script: async (script: string) => { state.script = script; return { code: 0, stdout: "EGG_COMPOSE_STATUS\tok\n", stderr: "" }; } }),
}));

import { readComposeWorkloadLogs } from "@/server/compose-inspection";

describe("compose service logs", () => {
  it("keeps the newest lines and the service's error output", async () => {
    await readComposeWorkloadLogs({ id: "server-1" } as never, "demo", "web", 200);
    const command = state.script.split("\n").find((line) => line.includes(" logs "))!;
    // A stand-in for `docker compose logs`: more than the byte cap, then a final error line.
    const fake = `docker() { for i in $(seq 1 200); do printf 'line %s %0500d\\n' "$i" 0; done; echo 'newest error' >&2; }\n`;
    const run = spawnSync("bash", ["-s"], { input: fake + command, encoding: "utf8" });
    expect(run.stdout).toContain("newest error");
    expect(run.stdout).toContain("line 200 ");
    expect(run.stdout).not.toContain("line 1 ");
  });
});
