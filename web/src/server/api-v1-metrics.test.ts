import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { createApiToken, principalFor, type Scope } from "@/server/api-tokens";
import { upsertUser } from "@/server/auth/session";
import { endpointById, callEndpoint } from "@/server/api-v1";
import { v1Route } from "@/server/api-v1-http";
import { schema } from "@/server/db";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
let metricsServerId: string;
let emptyServerId: string;
let pendingServerId: string;
let errorServerId: string;

const metricsEndpoint = endpointById("get_prometheus_metrics");
if (!metricsEndpoint) throw new Error("get_prometheus_metrics is not registered");
const metricsRoute = v1Route("get_prometheus_metrics");

const mint = async (scopes: Scope[]) =>
  (await createApiToken(userId, { name: "metrics test", scopes, expiresInDays: 7 })).secret;

const request = (secret?: string) =>
  new NextRequest("http://localhost:3000/api/v1/metrics", {
    method: "GET",
    headers: secret ? { authorization: `Bearer ${secret}` } : {},
  });

const runRoute = (secret?: string) => metricsRoute(request(secret), { params: Promise.resolve({}) });

const SAMPLE_LINE = /^egg_[a-z][a-z0-9_]*(?:\{[a-z_][a-z0-9_]*="(?:\\.|[^"\\])*"(?:,[a-z_][a-z0-9_]*="(?:\\.|[^"\\])*")*\})? -?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

beforeAll(async () => {
  ctx = await useFreshDb();
  const user = await upsertUser({ id: "metrics-user", name: "Metrics", email: null, slackId: null });
  userId = user.id;

  const server = async (id: string, nestUsername: string, status: "connected" | "pending" | "error") => {
    await ctx.db.insert(schema.servers).values({
      id,
      userId,
      nestUsername,
      host: `${id}.example.test`,
      publicKey: "ssh-ed25519 AAAA",
      privateKeyEnc: "sealed",
      keyFingerprint: "SHA256:test",
      status,
      createdAt: new Date(),
    });
  };

  metricsServerId = "srv-metrics";
  emptyServerId = "srv-empty";
  pendingServerId = "srv-pending";
  errorServerId = "srv-error";
  await server(metricsServerId, 'nest-"\\path\nline', "connected");
  await server(emptyServerId, "empty", "connected");
  await server(pendingServerId, "pending", "pending");
  await server(errorServerId, "error", "error");

  const now = new Date();
  const projectId = "project-metrics";
  await ctx.db.insert(schema.projects).values({
    id: projectId,
    userId,
    serverId: metricsServerId,
    slug: "metrics-project",
    name: "Metrics project",
    repoUrl: "https://github.com/example/metrics.git",
    runtime: "node",
    port: 3000,
    createdAt: now,
    updatedAt: now,
  });

  await ctx.db.insert(schema.deployments).values([
    {
      id: "deployment-recent",
      projectId,
      env: "production",
      state: "ready",
      source: "manual",
      branch: "main",
      port: 3000,
      releaseId: "release-recent",
      createdAt: new Date(now.getTime() - 60 * 60 * 1_000),
    },
    {
      id: "deployment-old",
      projectId,
      env: "production",
      state: "ready",
      source: "manual",
      branch: "main",
      port: 3000,
      releaseId: "release-old",
      createdAt: new Date(now.getTime() - 25 * 60 * 60 * 1_000),
    },
  ]);

  await ctx.db.insert(schema.alertEvents).values([
    {
      id: "alert-recent",
      projectId,
      type: "down",
      message: "recent alert",
      firedAt: new Date(now.getTime() - 30 * 60 * 1_000),
    },
    {
      id: "alert-old",
      projectId,
      type: "down",
      message: "old alert",
      firedAt: new Date(now.getTime() - 25 * 60 * 60 * 1_000),
    },
  ]);

  await ctx.db.insert(schema.usageSamples).values([
    {
      serverId: metricsServerId,
      at: new Date(now.getTime() - 2 * 60 * 1_000),
      cpuLoad: 0.5,
      cpus: 2,
      memUsedMb: 100,
      memTotalMb: 1_000,
      diskUsedMb: 50,
      diskTotalMb: 500,
    },
    {
      serverId: metricsServerId,
      at: new Date(now.getTime() - 1 * 60 * 1_000),
      cpuLoad: 1.5,
      cpus: 2,
      memUsedMb: 2_048,
      memTotalMb: 4_096,
      diskUsedMb: 1_024,
      diskTotalMb: 8_192,
    },
    {
      serverId: emptyServerId,
      at: new Date(now.getTime() - 1 * 60 * 1_000),
      cpuLoad: null,
      cpus: null,
      memUsedMb: null,
      memTotalMb: null,
      diskUsedMb: null,
      diskTotalMb: null,
    },
  ]);
});

afterAll(async () => ctx.cleanup());
beforeEach(() => rateLimiter().clear());

describe("Prometheus metrics endpoint", () => {
  it("requires a bearer token with resources:read", async () => {
    const missing = await runRoute();
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe("Bearer");

    const insufficient = await runRoute(await mint(["projects:read"]));
    expect(insufficient.status).toBe(403);
    const body = await insufficient.json();
    expect(body.error.code).toBe("forbidden");
  });

  it("renders the latest server samples, escaped labels, and instance totals", async () => {
    const secret = await mint(["resources:read"]);
    const principal = await principalFor(secret);
    expect(principal).not.toBeNull();

    const output = await callEndpoint(principal!, metricsEndpoint, {});
    expect(typeof output).toBe("string");
    const text = output as string;

    for (const name of [
      "egg_server_cpu_percent",
      "egg_server_memory_used_mb",
      "egg_server_memory_total_mb",
      "egg_server_disk_used_mb",
      "egg_server_disk_total_mb",
      "egg_server_up",
      "egg_projects_total",
      "egg_deployments_24h_total",
      "egg_alerts_24h_total",
    ]) {
      expect(text).toContain(`# HELP ${name} `);
      expect(text).toContain(`# TYPE ${name} gauge`);
    }

    const samples = text.split("\n").filter((line) => line.length > 0 && !line.startsWith("#"));
    expect(samples.length).toBeGreaterThan(0);
    for (const line of samples) expect(line).toMatch(SAMPLE_LINE);
    expect(text).not.toMatch(/\b(?:NaN|undefined)\b/);

    expect(samples.filter((line) => line.startsWith("egg_server_cpu_percent"))).toHaveLength(1);
    expect(samples).toContain(`egg_server_cpu_percent{server_id="${metricsServerId}",server_slug="nest-\\"\\\\path\\nline"} 75`);
    expect(samples).toContain(`egg_server_memory_used_mb{server_id="${metricsServerId}",server_slug="nest-\\"\\\\path\\nline"} 2048`);
    expect(samples).toContain(`egg_server_memory_total_mb{server_id="${metricsServerId}",server_slug="nest-\\"\\\\path\\nline"} 4096`);
    expect(samples).toContain(`egg_server_disk_used_mb{server_id="${metricsServerId}",server_slug="nest-\\"\\\\path\\nline"} 1024`);
    expect(samples).toContain(`egg_server_disk_total_mb{server_id="${metricsServerId}",server_slug="nest-\\"\\\\path\\nline"} 8192`);
    expect(samples).not.toContain(`egg_server_cpu_percent{server_id="${metricsServerId}",server_slug="nest-\\"\\\\path\\nline"} 25`);
    expect(samples.some((line) => line.includes(`server_id="${emptyServerId}"`) && !line.startsWith("egg_server_up"))).toBe(false);
    expect(samples).toContain(`egg_server_up{server_id="${metricsServerId}",server_slug="nest-\\"\\\\path\\nline"} 1`);
    expect(samples).toContain(`egg_server_up{server_id="${emptyServerId}",server_slug="empty"} 1`);
    expect(samples).toContain(`egg_server_up{server_id="${errorServerId}",server_slug="error"} 0`);
    expect(samples.some((line) => line.includes(`server_id="${pendingServerId}"`))).toBe(false);

    expect(samples).toContain("egg_projects_total 1");
    expect(samples).toContain("egg_deployments_24h_total 1");
    expect(samples).toContain("egg_alerts_24h_total 1");
  });
});

describe("Prometheus metrics visibility", () => {
  const scrape = async (secret: string) => (await callEndpoint((await principalFor(secret))!, metricsEndpoint, {})) as string;
  const samplesOf = (text: string) => text.split("\n").filter((line) => line.length > 0 && !line.startsWith("#"));

  it("shows another user none of this account's servers or totals", async () => {
    const outsider = await upsertUser({ id: "metrics-outsider", name: "Outsider", email: null, slackId: null });
    const { secret } = await createApiToken(outsider.id, { name: "outsider", scopes: ["resources:read"], expiresInDays: 7 });
    expect(samplesOf(await scrape(secret))).toEqual(["egg_projects_total 0", "egg_deployments_24h_total 0", "egg_alerts_24h_total 0"]);
  });

  it("shows an instance administrator the whole instance", async () => {
    const admin = await upsertUser({ id: "metrics-admin", name: "Admin", email: null, slackId: null });
    await ctx.db.insert(schema.instanceAdmins).values({ userId: admin.id, grantedAt: new Date() });
    const { secret } = await createApiToken(admin.id, { name: "admin", scopes: ["resources:read"], expiresInDays: 7 });
    const samples = samplesOf(await scrape(secret));
    expect(samples.some((line) => line.includes(`server_id="${metricsServerId}"`))).toBe(true);
    expect(samples).toContain("egg_projects_total 1");
    expect(samples).toContain("egg_deployments_24h_total 1");
    expect(samples).toContain("egg_alerts_24h_total 1");
  });

  it("refuses a token limited to selected projects", async () => {
    const { secret } = await createApiToken(userId, { name: "limited", scopes: ["resources:read"], projectIds: ["project-metrics"], expiresInDays: 7 });
    const res = await runRoute(secret);
    expect(res.status).toBe(403);
  });
});
