import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";

vi.mock("@/server/auth/current", () => ({ getCurrentUser: vi.fn(), requireUser: vi.fn() }));
vi.mock("@/server/servers", async (original) => {
  const real = await original<typeof import("@/server/servers")>();
  return { ...real, withServerSession: vi.fn() };
});

import { POST } from "@/app/api/servers/[id]/build-cache/route";
import { formatMeta } from "@/server/activity";
import { getCurrentUser } from "@/server/auth/current";
import { CLEAR_BUILD_CACHE_SCRIPT, reclaimedSize } from "@/server/build-cache";
import { createServer, withServerSession } from "@/server/servers";
import { SshError } from "@/server/ssh/connection";

const ORIGIN = "http://localhost:3000";
const post = (id: string, body: unknown = { confirm: true }) =>
  POST(
    new NextRequest(`${ORIGIN}/x`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) }
  );

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let users = 0;
let owner: { id: string };
let serverId: string;

const script = vi.fn();
const reply = (code: number, stdout = "") => script.mockResolvedValue({ code, stdout, stderr: "" });
const audits = async () =>
  (await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.userId, owner.id))).filter((row) =>
    row.action.startsWith("server.build_cache")
  );

beforeAll(async () => {
  ctx = await useFreshDb();
});
afterAll(async () => {
  await ctx.cleanup();
});
beforeEach(async () => {
  // A new owner each time, so one test's requests do not count against the next one's rate limit.
  users += 1;
  owner = await upsertUser({ id: `cache${users}`, name: "Sam", email: null, slackId: null });
  serverId = (await createServer(owner.id, `sam-${users}`)).id;
  vi.mocked(getCurrentUser).mockResolvedValue(owner as never);
  script.mockReset();
  vi.mocked(withServerSession).mockReset();
  vi.mocked(withServerSession).mockImplementation(async (_server, run) => run({ script } as never));
});

describe("clearing the build cache", () => {
  it("prunes build cache, reports what was freed and records it", async () => {
    reply(0, "Total reclaimed space: 1.21GB\n");
    const res = await post(serverId);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ freed: "1.21GB" });
    expect(script).toHaveBeenCalledWith(CLEAR_BUILD_CACHE_SCRIPT, expect.objectContaining({ timeoutMs: 300_000 }));

    const [entry, ...others] = await audits();
    expect(others).toEqual([]);
    expect(entry).toMatchObject({ action: "server.build_cache_clear", target: serverId });
    expect(formatMeta(entry.action, JSON.parse(entry.meta!)).suffix).toBe("(freed 1.21GB)");
  });

  it("does nothing without an explicit confirmation", async () => {
    for (const body of [{}, { confirm: false }, { confirm: "true" }, { confirm: true, all: true }]) {
      expect((await post(serverId, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(withServerSession).not.toHaveBeenCalled();
    expect(await audits()).toEqual([]);
  });

  it("is only for the signed-in owner of the server", async () => {
    const mine = serverId;
    const other = await upsertUser({ id: "cache-other", name: "Kim", email: null, slackId: null });
    vi.mocked(getCurrentUser).mockResolvedValue(other as never);
    expect((await post(mine)).status).toBe(404);
    vi.mocked(getCurrentUser).mockResolvedValue(null as never);
    expect((await post(mine)).status).toBe(401);
    expect(withServerSession).not.toHaveBeenCalled();
  });

  it("says when Docker is missing or unreachable, with nothing to record", async () => {
    for (const [code, error] of [[90, "docker_missing"], [91, "docker_unavailable"]] as const) {
      reply(code);
      const res = await post(serverId);
      expect(res.status).toBe(409);
      expect((await res.json()).error.code).toBe(error);
    }
    expect(await audits()).toEqual([]);
  });

  it("records a clear that Docker refused", async () => {
    reply(1, "Error response from daemon: a prune operation is already running\n");
    const res = await post(serverId);
    expect(res.status).toBe(502);
    expect((await res.json()).error.message).toContain("a prune operation is already running");
    expect((await audits()).map((row) => row.action)).toEqual(["server.build_cache_clear_failed"]);
  });

  it("records a clear cut off partway, but not a connection that never opened", async () => {
    vi.mocked(withServerSession).mockRejectedValueOnce(new SshError("Could not reach the server.", "network"));
    expect((await post(serverId)).status).toBe(502);
    expect(await audits()).toEqual([]);

    script.mockRejectedValue(new SshError("Command timed out after 300s", "timeout"));
    expect((await post(serverId)).status).toBe(504);
    expect((await audits()).map((row) => row.action)).toEqual(["server.build_cache_clear_failed"]);
  });

  it("limits how often it can be asked for", async () => {
    reply(0, "Total:\t0B\n");
    for (let i = 0; i < 5; i++) expect((await post(serverId)).status).toBe(200);
    expect((await post(serverId)).status).toBe(429);
    expect(script).toHaveBeenCalledTimes(5);
  });
});

describe("the remote script", () => {
  it("reads the freed size from either Docker output", () => {
    expect(reclaimedSize("ID\tRECLAIMABLE\tSIZE\nTotal:\t512.3MB\n")).toBe("512.3MB");
    expect(reclaimedSize("Deleted build cache objects:\nabc\n\nTotal reclaimed space: 0B\n")).toBe("0B");
    expect(reclaimedSize("nothing to report\n")).toBeNull();
  });

  const hasBash = spawnSync("bash", ["-c", "exit 0"]).status === 0;

  it.skipIf(!hasBash)("runs no Docker command that removes anything but build cache", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "egg-build-cache-"));
    try {
      // A stand-in for Docker that records every call. The script is prefixed so it wins over a real one.
      await writeFile(
        path.join(dir, "docker"),
        '#!/bin/sh\necho "$*" >> calls\n[ "$1" = version ] && exit "${DOWN:-0}"\necho "Total: 3MB"\nexit "${FAIL:-0}"\n'
      );
      await chmod(path.join(dir, "docker"), 0o755);
      const run = (prefix = "") =>
        spawnSync("bash", ["-s"], { cwd: dir, input: `PATH="$PWD:$PATH"\n${prefix}${CLEAR_BUILD_CACHE_SCRIPT}`, encoding: "utf8" });

      const ok = run();
      expect(ok.status, ok.stderr).toBe(0);
      expect(reclaimedSize(ok.stdout)).toBe("3MB");
      expect((await readFile(path.join(dir, "calls"), "utf8")).trim().split("\n")).toEqual([
        "version",
        "builder prune --all --force",
      ]);

      // A failed prune is not hidden by the pipe, and an unreachable daemon stops before pruning.
      expect(run("export FAIL=1\n").status).toBe(1);
      await rm(path.join(dir, "calls"));
      expect(run("export DOWN=1\n").status).toBe(91);
      expect((await readFile(path.join(dir, "calls"), "utf8")).trim()).toBe("version");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
