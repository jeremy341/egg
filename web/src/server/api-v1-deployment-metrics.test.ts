import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Principal } from "@/server/api-tokens";
import { callEndpoint, endpointById } from "@/server/api-v1";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { createProject, deployBranch } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

const NOW = new Date("2026-11-25T12:00:00.000Z");

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
let projectId: string;
let otherProjectId: string;
let deploymentId: string;
let otherDeploymentId: string;

const endpoint = () => {
  const found = endpointById("get_deployment_metrics");
  if (!found) throw new Error("Missing get_deployment_metrics endpoint");
  return found;
};

const reader = (): Principal => ({ userId, tokenId: "metrics-token", scopes: ["deployments:read"] });

beforeAll(async () => {
  ctx = await useFreshDb();
  const owner = await upsertUser({ id: "deployment-metrics-owner", name: "Owner", email: null, slackId: null });
  const other = await upsertUser({ id: "deployment-metrics-other", name: "Other", email: null, slackId: null });
  userId = owner.id;

  const ownerServerId = (await createServer(owner.id, "metrics-owner")).id;
  const otherServerId = (await createServer(other.id, "metrics-other")).id;
  const project = await createProject(owner.id, {
    serverId: ownerServerId,
    name: "Metrics owner",
    slug: "metrics-owner",
    repoUrl: "https://github.com/metrics/owner.git",
    runtime: "node",
    port: 3000,
  });
  const otherProject = await createProject(other.id, {
    serverId: otherServerId,
    name: "Metrics other",
    slug: "metrics-other",
    repoUrl: "https://github.com/metrics/other.git",
    runtime: "node",
    port: 3001,
  });
  projectId = project.id;
  otherProjectId = otherProject.id;
  deploymentId = (await deployBranch(owner.id, project.id)).id;
  otherDeploymentId = (await deployBranch(other.id, otherProject.id)).id;
});

afterAll(async () => {
  await ctx.cleanup();
  vi.useRealTimers();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  await ctx.db.delete(schema.projectSamples);
  await ctx.db.insert(schema.projectSamples).values([
    // Attributed to this release: one older than the window, three inside, one after "now".
    { projectId, deploymentId, at: new Date("2026-11-25T10:00:00.000Z"), memMb: 900, cpuPercent: 90, cpuNs: 1, restarts: 50 },
    { projectId, deploymentId, at: new Date("2026-11-25T11:05:00.000Z"), memMb: 100, cpuPercent: 10, cpuNs: 1, restarts: 2 },
    { projectId, deploymentId, at: new Date("2026-11-25T11:19:00.000Z"), memMb: 300, cpuPercent: null, cpuNs: 1, restarts: 5 },
    { projectId, deploymentId, at: new Date("2026-11-25T11:59:00.000Z"), memMb: 50, cpuPercent: 5, cpuNs: 1, restarts: 1 },
    { projectId, deploymentId, at: new Date("2026-11-25T12:01:00.000Z"), memMb: 1000, cpuPercent: 100, cpuNs: 1, restarts: 100 },
    // A later release of the same project, and another project's samples: never mixed in.
    { projectId, deploymentId: otherDeploymentId, at: new Date("2026-11-25T11:10:00.000Z"), memMb: 200, cpuPercent: 20, cpuNs: 1, restarts: 3 },
    { projectId: otherProjectId, deploymentId: otherDeploymentId, at: new Date("2026-11-25T11:05:00.000Z"), memMb: 999, cpuPercent: 999, cpuNs: 1, restarts: 999 },
  ]);
});

describe("get_deployment_metrics", () => {
  it("is a read endpoint at the deployment metrics path", () => {
    expect(endpoint()).toMatchObject({
      id: "get_deployment_metrics",
      method: "GET",
      path: "/deployments/{deploymentId}/metrics",
      scope: "deployments:read",
      readOnly: true,
    });
  });

  it("reads only samples attributed to this release, inside the requested hours", async () => {
    const result = await callEndpoint(reader(), endpoint(), { deploymentId, hours: "1" });
    expect(result).toEqual({
      metrics: {
        deploymentId,
        projectId,
        projectSlug: "metrics-owner",
        hours: 1,
        sampleCount: 3,
        sampled: false,
        memPeakMb: 300,
        cpuPeakPercent: 10,
        points: [
          { at: "2026-11-25T11:05:00.000Z", memMb: 100, cpuPercent: 10 },
          { at: "2026-11-25T11:19:00.000Z", memMb: 300, cpuPercent: null },
          { at: "2026-11-25T11:59:00.000Z", memMb: 50, cpuPercent: 5 },
        ],
      },
    });
  });

  it("condenses a long history to 300 points, with peaks over every source sample", async () => {
    await ctx.db.delete(schema.projectSamples);
    await ctx.db.insert(schema.projectSamples).values(
      Array.from({ length: 301 }, (_, index) => ({
        projectId,
        deploymentId,
        at: new Date(NOW.getTime() - (301 - index) * 60_000),
        memMb: 10 + (index % 7),
        cpuPercent: index % 3 === 0 ? null : 1,
        cpuNs: 1,
        restarts: index,
      })),
    );
    const result = (await callEndpoint(reader(), endpoint(), { deploymentId })) as {
      metrics: {
        deploymentId: string;
        hours: number;
        sampleCount: number;
        sampled: boolean;
        memPeakMb: number | null;
        cpuPeakPercent: number | null;
        points: unknown[];
      };
    };
    expect(result.metrics).toMatchObject({
      deploymentId,
      hours: 24,
      sampleCount: 301,
      sampled: true,
      memPeakMb: 16,
      cpuPeakPercent: 1,
    });
    expect(result.metrics.points).toHaveLength(300);
  });

  it("defaults to 24 hours and bounds the hours value", () => {
    const ep = endpoint();
    expect(ep.input.parse({ deploymentId })).toMatchObject({ hours: 24 });
    expect(ep.input.parse({ deploymentId, hours: "1" })).toMatchObject({ hours: 1 });
    expect(ep.input.parse({ deploymentId, hours: "168" })).toMatchObject({ hours: 168 });
    for (const hours of ["0", "169", "1.5"]) expect(() => ep.input.parse({ deploymentId, hours })).toThrow();
  });

  it("requires deployments:read before reading samples", async () => {
    await expect(
      callEndpoint({ ...reader(), scopes: [] }, endpoint(), { deploymentId }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("returns 404 for a deployment owned by another caller", async () => {
    await expect(
      callEndpoint(reader(), endpoint(), { deploymentId: otherDeploymentId }),
    ).rejects.toMatchObject({ status: 404 });
  });
});
