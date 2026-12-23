import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";
import { collectMetrics, renderMetrics } from "@/server/metrics";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;

beforeAll(async () => {
  ctx = await useFreshDb();
});

afterAll(async () => {
  await ctx.cleanup();
});

describe("renderMetrics", () => {
  it("emits Prometheus help and type metadata and escapes and sorts status labels", () => {
    const snapshot = {
      usersTotal: 2,
      serversByStatus: [
        { status: "z\\path\"line\nbreak", count: 1 },
        { status: "connected", count: 1 },
      ],
      projectsTotal: 3,
      deploymentsByStatus: [
        { status: "ready", count: 2 },
        { status: "queued", count: 1 },
      ],
      queuedOldestAgeSeconds: 12,
      workerLastHeartbeatAgeSeconds: 5,
      sessionsActive: 4,
      databaseSizeBytes: 4096,
      scrapeErrorsTotal: 0,
    };

    const text = renderMetrics(snapshot);

    expect(text).toContain("# HELP egg_users_total Number of users in this Egg instance.");
    expect(text).toContain("# TYPE egg_users_total gauge\negg_users_total 2");
    expect(text).toContain('egg_servers_total{status="connected"} 1');
    expect(text).toContain(String.raw`egg_servers_total{status="z\\path\"line\nbreak"} 1`);
    expect(text.indexOf('status="connected"')).toBeLessThan(text.indexOf('status="z\\\\path'));
    expect(text).toContain("# TYPE egg_scrape_errors_total counter\negg_scrape_errors_total 0");
    expect(text.endsWith("\n")).toBe(true);
    expect(renderMetrics({ ...snapshot, serversByStatus: [...snapshot.serversByStatus].reverse(), deploymentsByStatus: [...snapshot.deploymentsByStatus].reverse() })).toBe(text);
  });
});

describe("collectMetrics", () => {
  it("reports seeded counts and lease age without exposing account, host, or project details", async () => {
    const now = Date.now();
    const createdAt = new Date(now - 7_200_000);
    await ctx.db.insert(schema.users).values({
      id: "metrics-private-user-id",
      hackClubId: "metrics-private-hackclub-id",
      name: "Metrics Private Name",
      email: "metrics-private@example.test",
      createdAt,
    });
    await ctx.db.insert(schema.servers).values([
      { id: "metrics-connected", userId: "metrics-private-user-id", nestUsername: "metrics-private-hostname", host: "metrics-private-host.example.test", publicKey: "ssh-ed25519 test", privateKeyEnc: "sealed", keyFingerprint: "SHA256:test", status: "connected", createdAt },
      { id: "metrics-error", userId: "metrics-private-user-id", nestUsername: "another-private-hostname", host: "another-private-host.example.test", publicKey: "ssh-ed25519 test", privateKeyEnc: "sealed", keyFingerprint: "SHA256:test", status: "error", createdAt },
    ]);
    await ctx.db.insert(schema.projects).values({
      id: "metrics-private-project-id",
      userId: "metrics-private-user-id",
      serverId: "metrics-connected",
      slug: "metrics-private-project-slug",
      name: "Metrics Private Project Name",
      repoUrl: "https://metrics-private-repo.example.test/private.git",
      runtime: "node",
      port: 3000,
      createdAt,
      updatedAt: createdAt,
    });
    await ctx.db.insert(schema.deployments).values([
      { id: "metrics-queued-deployment", projectId: "metrics-private-project-id", env: "production", state: "queued", source: "manual", branch: "main", port: 3000, releaseId: "queued-release", createdAt },
      { id: "metrics-ready-deployment", projectId: "metrics-private-project-id", env: "production", state: "ready", source: "manual", branch: "main", port: 3000, releaseId: "ready-release", createdAt },
      { id: "metrics-error-deployment", projectId: "metrics-private-project-id", env: "production", state: "error", source: "manual", branch: "main", port: 3000, releaseId: "error-release", createdAt },
    ]);
    await ctx.db.insert(schema.sessions).values({
      id: "metrics-session",
      userId: "metrics-private-user-id",
      createdAt,
      expiresAt: new Date(now + 3_600_000),
    });
    await ctx.db.insert(schema.jobs).values({
      id: "metrics-running-job",
      type: "deploy",
      deploymentId: "metrics-queued-deployment",
      projectId: "metrics-private-project-id",
      state: "running",
      lockedBy: "metrics-private-worker-id",
      lockedAt: new Date(now - 30_000),
      createdAt,
    });

    const text = renderMetrics(await collectMetrics());

    expect(text).toContain("egg_users_total 1");
    expect(text).toContain('egg_servers_total{status="connected"} 1');
    expect(text).toContain('egg_servers_total{status="error"} 1');
    expect(text).toContain("egg_projects_total 1");
    expect(text).toContain('egg_deployments_total{status="queued"} 1');
    expect(text).toContain('egg_deployments_total{status="ready"} 1');
    expect(text).toContain('egg_deployments_total{status="error"} 1');
    expect(text).toMatch(/egg_deployments_queued_oldest_age_seconds [7-8][0-9]{3}(?:\.\d+)?/);
    expect(text).toMatch(/egg_worker_last_heartbeat_age_seconds 3[0-9](?:\.\d+)?/);
    expect(text).toContain("egg_sessions_active 1");
    expect(text).toMatch(/egg_database_size_bytes [1-9][0-9]*/);
    for (const privateValue of [
      "metrics-private-user-id",
      "metrics-private-hackclub-id",
      "Metrics Private Name",
      "metrics-private@example.test",
      "metrics-private-hostname",
      "metrics-private-host.example.test",
      "Metrics Private Project Name",
      "metrics-private-project-slug",
      "metrics-private-repo.example.test",
      "metrics-private-worker-id",
    ]) expect(text).not.toContain(privateValue);
  });

  it("omits the failed aggregate metric family and increments scrape errors when one query fails", async () => {
    vi.spyOn(ctx.db, "all").mockRejectedValueOnce(new Error("private database details"));

    const text = renderMetrics(await collectMetrics());

    expect(text).not.toContain("# HELP egg_servers_total");
    expect(text).toContain("egg_projects_total 1");
    expect(text).toContain("egg_scrape_errors_total 1");
    expect(text).not.toContain("private database details");
  });
});
