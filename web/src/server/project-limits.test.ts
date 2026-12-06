import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { upsertUser } from "@/server/auth/session";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import { projectResourceLimitsStateFor, resourceLimitsFor, setProjectResourceLimits } from "@/server/project-limits";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let owner: { id: string };
let projectId: string;

beforeAll(async () => {
  ctx = await useFreshDb();
  owner = await upsertUser({ id: "resource-limits-owner", name: "Owner", email: null, slackId: null });
  const server = await createServer(owner.id, "resource-limits-server");
  const project = await createProject(owner.id, {
    serverId: server.id,
    name: "Resource limited app",
    slug: "resource-limited-app",
    repoUrl: "https://github.com/acme/app.git",
    runtime: "node",
    port: 3000,
  });
  projectId = project.id;
});

afterAll(async () => {
  await ctx.cleanup();
});

describe("project resource limits", () => {
  it("returns nulls before limits exist and round-trips partial upserts", async () => {
    expect(await projectResourceLimitsStateFor(projectId)).toEqual({
      cpuCores: null,
      memoryLimitMb: null,
      updatedAt: null,
    });

    const saved = await setProjectResourceLimits(owner.id, projectId, { cpuCores: 1.25, memoryLimitMb: 512 });
    expect(saved).toMatchObject({ cpuCores: 1.25, memoryLimitMb: 512 });
    expect(saved.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(await resourceLimitsFor(projectId)).toEqual({ cpuCores: 1.25, memoryLimitMb: 512 });

    const partial = await setProjectResourceLimits(owner.id, projectId, { cpuCores: 2.5 });
    expect(partial).toMatchObject({ cpuCores: 2.5, memoryLimitMb: 512 });
  });

  it("clears a single field and clears both limits when both are null", async () => {
    await setProjectResourceLimits(owner.id, projectId, { cpuCores: 1, memoryLimitMb: 256 });
    await setProjectResourceLimits(owner.id, projectId, { cpuCores: null });
    expect(await resourceLimitsFor(projectId)).toEqual({ cpuCores: null, memoryLimitMb: 256 });

    const cleared = await setProjectResourceLimits(owner.id, projectId, { cpuCores: null, memoryLimitMb: null });
    expect(cleared.cpuCores).toBeNull();
    expect(cleared.memoryLimitMb).toBeNull();
    expect(cleared.updatedAt).not.toBeNull();
  });

  it("refuses CPU values outside the supported range or precision", async () => {
    for (const cpuCores of [0, 17, 1.001]) {
      await expect(setProjectResourceLimits(owner.id, projectId, { cpuCores })).rejects.toMatchObject({ status: 400 });
    }
  });

  it("refuses memory values outside the supported range or integer unit", async () => {
    for (const memoryLimitMb of [127, 128.5, 65_537]) {
      await expect(setProjectResourceLimits(owner.id, projectId, { memoryLimitMb })).rejects.toMatchObject({ status: 400 });
    }
  });
});
