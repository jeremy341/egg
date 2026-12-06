import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { createApiToken, type Scope } from "@/server/api-tokens";
import { upsertUser } from "@/server/auth/session";
import { endpointById } from "@/server/api-v1";
import { v1Route } from "@/server/api-v1-http";
import { DEPLOY_STATES } from "@/server/db/schema";
import { schema } from "@/server/db";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let ownerUserId: string;
let emptyUserId: string;
let ownerToken: string;
let emptyToken: string;
let fixtureNow: Date;

const registeredEndpoint = endpointById("get_usage");

const insertServer = async (id: string, userId: string, nestUsername: string) => {
  await ctx.db.insert(schema.servers).values({
    id,
    userId,
    nestUsername,
    host: `${id}.example.test`,
    publicKey: "ssh-ed25519 AAAA",
    privateKeyEnc: "sealed",
    keyFingerprint: "SHA256:test",
    status: "connected",
    createdAt: fixtureNow,
  });
};

const insertProject = async (id: string, userId: string, serverId: string, slug: string) => {
  await ctx.db.insert(schema.projects).values({
    id,
    userId,
    serverId,
    slug,
    name: slug,
    repoUrl: `https://github.com/example/${slug}.git`,
    runtime: "node",
    port: 3000,
    createdAt: fixtureNow,
    updatedAt: fixtureNow,
  });
};

const insertDeployment = (
  id: string,
  projectId: string,
  state: (typeof DEPLOY_STATES)[number],
  createdAt: Date,
) => ({
  id,
  projectId,
  env: "production" as const,
  state,
  source: "manual" as const,
  branch: "main",
  port: 3000,
  releaseId: id,
  createdAt,
});

const mint = async (userId: string, scopes: Scope[] = ["resources:read"]) =>
  (await createApiToken(userId, { name: "account usage test", scopes: [...scopes], expiresInDays: 7 })).secret;

const runRoute = (token: string, query = "") => {
  const request = new NextRequest(`http://localhost:3000/api/v1/usage${query}`, {
    method: "GET",
    headers: { authorization: `Bearer ${token}` },
  });
  return v1Route("get_usage")(request, { params: Promise.resolve({}) });
};

beforeAll(async () => {
  ctx = await useFreshDb();
  fixtureNow = new Date();
  ownerUserId = (await upsertUser({ id: "account-usage-owner", name: "Owner", email: null, slackId: null })).id;
  const foreignUserId = (await upsertUser({ id: "account-usage-foreign", name: "Foreign", email: null, slackId: null })).id;
  emptyUserId = (await upsertUser({ id: "account-usage-empty", name: "Empty", email: null, slackId: null })).id;

  await insertServer("srv-account-owner", ownerUserId, "owner-nest");
  await insertServer("srv-account-empty", ownerUserId, "empty-nest");
  await insertServer("srv-account-foreign", foreignUserId, "foreign-nest");
  await insertProject("project-account-zulu", ownerUserId, "srv-account-owner", "zulu");
  await insertProject("project-account-alpha", ownerUserId, "srv-account-empty", "alpha");
  await insertProject("project-account-foreign", foreignUserId, "srv-account-foreign", "foreign-project");

  await ctx.db.insert(schema.deployments).values([
    insertDeployment("account-ready", "project-account-zulu", "ready", new Date(fixtureNow.getTime() - 60 * 60_000)),
    insertDeployment("account-error", "project-account-zulu", "error", new Date(fixtureNow.getTime() - 50 * 60_000)),
    insertDeployment("account-canceled", "project-account-zulu", "canceled", new Date(fixtureNow.getTime() - 40 * 60_000)),
    insertDeployment("account-queued", "project-account-alpha", "queued", new Date(fixtureNow.getTime() - 30 * 60_000)),
    insertDeployment("account-old", "project-account-alpha", "building", new Date(fixtureNow.getTime() - 10 * 24 * 60 * 60_000)),
    insertDeployment("account-foreign", "project-account-foreign", "ready", new Date(fixtureNow.getTime() - 20 * 60_000)),
  ]);

  await ctx.db.insert(schema.projectSamples).values([
    { projectId: "project-account-zulu", deploymentId: "account-ready", at: new Date(fixtureNow.getTime() - 2 * 60 * 60_000), cpuPercent: 20, memMb: 256 },
    { projectId: "project-account-zulu", deploymentId: null, at: new Date(fixtureNow.getTime() - 60 * 60_000), cpuPercent: 40, memMb: null },
    { projectId: "project-account-zulu", deploymentId: "account-error", at: new Date(fixtureNow.getTime() - 30 * 60_000), cpuPercent: null, memMb: 512 },
    { projectId: "project-account-zulu", deploymentId: null, at: new Date(fixtureNow.getTime() - 20 * 24 * 60 * 60_000), cpuPercent: 1_000, memMb: 4_096 },
    { projectId: "project-account-foreign", deploymentId: "account-foreign", at: new Date(fixtureNow.getTime() - 10 * 60_000), cpuPercent: 99, memMb: 999 },
  ]);

  await ctx.db.insert(schema.usageSamples).values([
    { serverId: "srv-account-owner", at: new Date(fixtureNow.getTime() - 2 * 60 * 60_000), cpuLoad: 1.25, cpus: 2, memUsedMb: 300, memTotalMb: 1_000, diskUsedMb: 500, diskTotalMb: 2_000 },
    { serverId: "srv-account-owner", at: new Date(fixtureNow.getTime() - 60 * 60_000), cpuLoad: 4, cpus: 2, memUsedMb: 700, memTotalMb: 1_000, diskUsedMb: 2_048, diskTotalMb: 4_000 },
    { serverId: "srv-account-owner", at: new Date(fixtureNow.getTime() - 20 * 24 * 60 * 60_000), cpuLoad: 99, cpus: 2, memUsedMb: 9_999, memTotalMb: 10_000, diskUsedMb: 99_999, diskTotalMb: 100_000 },
    { serverId: "srv-account-foreign", at: new Date(fixtureNow.getTime() - 10 * 60_000), cpuLoad: 100, cpus: 1, memUsedMb: 10_000, memTotalMb: 10_000, diskUsedMb: 100_000, diskTotalMb: 100_000 },
  ]);

  ownerToken = await mint(ownerUserId);
  emptyToken = await mint(emptyUserId);
});

afterAll(async () => ctx.cleanup());
beforeEach(() => rateLimiter().clear());

describe("account usage endpoint registration", () => {
  it("registers the principal-scoped GET /usage resource endpoint", () => {
    expect(registeredEndpoint).toMatchObject({
      id: "get_usage",
      method: "GET",
      path: "/usage",
      scope: "resources:read",
      bucket: "read",
      tag: "Resources",
    });
  });
});

describe.skipIf(!registeredEndpoint)("account usage rollup", () => {
  it("returns only owned projects and servers, with projects sorted by slug", async () => {
    const response = await runRoute(ownerToken);
    expect(response.status).toBe(200);
    const { usage } = await response.json();

    expect(usage.projects.map((project: { projectId: string; slug: string }) => [project.projectId, project.slug])).toEqual([
      ["project-account-alpha", "alpha"],
      ["project-account-zulu", "zulu"],
    ]);
    expect(usage.servers.map((server: { serverId: string }) => server.serverId)).toEqual([
      "srv-account-empty",
      "srv-account-owner",
    ]);
    expect(JSON.stringify(usage)).not.toContain("foreign");
  });

  it("defaults to 7d and rejects unsupported windows", async () => {
    const defaultResponse = await runRoute(ownerToken);
    expect(defaultResponse.status).toBe(200);
    expect((await defaultResponse.json()).usage.window).toBe("7d");

    const invalidResponse = await runRoute(ownerToken, "?window=90d");
    expect(invalidResponse.status).toBe(400);
    expect((await invalidResponse.json()).error.code).toBe("validation");
  });

  it("computes per-project means and peaks over non-null values and counts every sample row", async () => {
    const response = await runRoute(ownerToken, "?window=7d");
    const { usage } = await response.json();
    const project = usage.projects.find((item: { projectId: string }) => item.projectId === "project-account-zulu");

    expect(project).toMatchObject({
      memMeanMb: 384,
      memPeakMb: 512,
      cpuMeanPercent: 30,
      cpuPeakPercent: 40,
      sampleCount: 3,
    });
  });

  it("counts deployment states across owned projects in the requested window", async () => {
    const sevenDayResponse = await runRoute(ownerToken, "?window=7d");
    const sevenDayUsage = (await sevenDayResponse.json()).usage;
    expect(sevenDayUsage.deployments).toEqual({
      total: 4,
      succeeded: 1,
      failed: 1,
      byState: { queued: 1, building: 0, deploying: 0, ready: 1, error: 1, canceled: 1 },
    });

    const thirtyDayResponse = await runRoute(ownerToken, "?window=30d");
    const thirtyDayUsage = (await thirtyDayResponse.json()).usage;
    expect(thirtyDayUsage.deployments.total).toBe(5);
    expect(thirtyDayUsage.deployments.byState.building).toBe(1);
  });

  it("caps 30d sample reads and disclosed coverage at Egg's seven-day retention", async () => {
    const response = await runRoute(ownerToken, "?window=30d");
    const { usage } = await response.json();

    expect(usage.window).toBe("30d");
    expect(usage.sampleCoverageHours).toBe(168);
    expect(usage.generatedAt).toBe(new Date(usage.generatedAt).toISOString());
    expect(usage.projects.find((item: { projectId: string }) => item.projectId === "project-account-zulu")).toMatchObject({
      cpuMeanPercent: 30,
      cpuPeakPercent: 40,
      memMeanMb: 384,
      memPeakMb: 512,
      sampleCount: 3,
    });
    expect(usage.servers.find((item: { serverId: string }) => item.serverId === "srv-account-owner")).toMatchObject({
      cpuLoadPeak: 4,
      memPeakMb: 700,
      diskUsedPeakMb: 2_048,
    });
  });

  it("returns a stable empty-account shape with zero counts", async () => {
    const response = await runRoute(emptyToken);
    expect(response.status).toBe(200);
    const { usage } = await response.json();

    expect(usage.window).toBe("7d");
    expect(usage.sampleCoverageHours).toBe(168);
    expect(usage.projects).toEqual([]);
    expect(usage.servers).toEqual([]);
    expect(usage.deployments).toEqual({
      total: 0,
      succeeded: 0,
      failed: 0,
      byState: Object.fromEntries(DEPLOY_STATES.map((state) => [state, 0])),
    });
  });

  it("requires resources:read", async () => {
    const projectOnlyToken = await mint(ownerUserId, ["projects:read"]);
    const response = await runRoute(projectOnlyToken);

    expect(response.status).toBe(403);
    expect((await response.json()).error.message).toContain("resources:read");
  });
});
