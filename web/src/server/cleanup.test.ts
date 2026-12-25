import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { createOrganization } from "@/server/organizations";
import { createProject, enqueueDeployment } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import { cancelCleanup, getCleanupStatus, requestAccountCleanup, requestProjectCleanup, retryCleanup, runCleanupOnce } from "@/server/cleanup";
import type { NestSession } from "@/server/ssh/connection";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
let server: Awaited<ReturnType<typeof createServer>>;
let project: Awaited<ReturnType<typeof createProject>>;

beforeEach(async () => {
  ctx = await useFreshDb();
  userId = (await upsertUser({ id: "cleanup-user", name: "Cleanup User", email: null, slackId: null })).id;
  server = await createServer(userId, "cleanup-nest");
  project = await createProject(userId, {
    serverId: server.id,
    repoUrl: "https://github.com/example/cleanup",
    runtime: "node",
    name: "Cleanup app",
    slug: "cleanup-app",
    port: 3000,
  });
});
afterEach(async () => ctx.cleanup());

describe("durable cleanup requests", () => {
  it("does not start before the persisted drain deadline and can cancel before execution", async () => {
    const job = await requestProjectCleanup(userId, project.id);
    const connect = vi.fn();
    expect(await runCleanupOnce({ connect, closeTerminals: async () => {}, unitDir: "/tmp/units" }, new Date(job.requestedAt))).toBeNull();
    expect(connect).not.toHaveBeenCalled();
    await cancelCleanup(userId, job.id);
    await expect(enqueueDeployment(project, { env: "production", source: "manual", branch: "after-cancel" })).resolves.toBeTruthy();
  });
  it("cancels queued work, waits five minutes, and blocks new deployments", async () => {
    const queued = await enqueueDeployment(project, { env: "production", source: "manual", branch: "main" });
    const job = await requestProjectCleanup(userId, project.id);
    const status = await getCleanupStatus(userId, job.id);
    expect(status).toMatchObject({ state: "draining", step: "draining" });
    expect(status.notBefore.getTime() - status.requestedAt.getTime()).toBe(5 * 60_000);
    const deployment = await ctx.db.select().from(schema.deployments).where(eq(schema.deployments.id, queued.id)).get();
    expect(deployment?.state).toBe("canceled");
    await expect(enqueueDeployment(project, { env: "production", source: "manual", branch: "again" })).rejects.toMatchObject({ status: 409 });
  });

  it("preserves the project and failed target status when remote cleanup fails, then allows retry", async () => {
    const job = await requestProjectCleanup(userId, project.id);
    await ctx.db.update(schema.cleanupJobs).set({ notBefore: new Date(Date.now() - 1000) }).where(eq(schema.cleanupJobs.id, job.id));
    const failedSession = {
      script: vi.fn(async (script: string) => script.includes("PROBE")
        ? { code: 0, stdout: "uid=1\nhome=/home/cleanup\nsystemd_state=running\n", stderr: "" }
        : { code: 44, stdout: "", stderr: "stop failed" }),
      close: vi.fn(),
    } as unknown as NestSession;
    await runCleanupOnce({ connect: async () => failedSession, closeTerminals: async () => {}, unitDir: "/tmp/units" });
    const status = await getCleanupStatus(userId, job.id);
    expect(status.state).toBe("failed");
    expect(status.items[0]).toMatchObject({ state: "failed" });
    expect(await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, project.id)).get()).toBeTruthy();
    await retryCleanup(userId, job.id);
    expect((await getCleanupStatus(userId, job.id)).state).toBe("draining");
  });

  it("leaves no lease heartbeat running when reading the cleanup's items fails", async () => {
    const job = await requestProjectCleanup(userId, project.id);
    await ctx.db.update(schema.cleanupJobs).set({ notBefore: new Date(Date.now() - 1000) }).where(eq(schema.cleanupJobs.id, job.id));
    const select = ctx.db.select.bind(ctx.db);
    const spy = vi.spyOn(ctx.db, "select").mockImplementation(((...args: Parameters<typeof select>) => {
      const builder = select(...args);
      const from = builder.from.bind(builder);
      builder.from = ((table: Parameters<typeof from>[0]) => {
        if (table === schema.cleanupItems) throw new Error("database is locked");
        return from(table);
      }) as typeof builder.from;
      return builder;
    }) as typeof ctx.db.select);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await runCleanupOnce({ connect: vi.fn(), closeTerminals: async () => {}, unitDir: "/tmp/units" });
      // A heartbeat left behind would renew the lease for ever, so the cleanup could never be retried.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      spy.mockRestore();
    }
    expect(await getCleanupStatus(userId, job.id)).toMatchObject({ state: "failed", error: "database is locked" });
  });

  it.each([["succeeded", 0], ["failed", 44]])("leaves a taken-over cleanup alone when the old worker's removal %s", async (_how, code) => {
    const job = await requestProjectCleanup(userId, project.id);
    const due = () => ctx.db.update(schema.cleanupJobs).set({ notBefore: new Date(Date.now() - 1000) }).where(eq(schema.cleanupJobs.id, job.id));
    await due();
    const session = {
      script: async (script: string) => {
        if (script.includes('echo "uid=')) return { code: 0, stdout: "uid=1\nhome=/home/cleanup\n", stderr: "" };
        // The lease runs out mid-removal and the owner retries, as after a worker they believe is stopped.
        await ctx.db.update(schema.cleanupJobs).set({ leaseUntil: new Date(Date.now() - 1000) }).where(eq(schema.cleanupJobs.id, job.id));
        await retryCleanup(userId, job.id, true);
        return { code, stdout: "", stderr: code ? "stop failed" : "" };
      },
      close: vi.fn(),
    } as unknown as NestSession;

    await runCleanupOnce({ connect: async () => session, closeTerminals: async () => {}, unitDir: "/tmp/units" });

    const status = await getCleanupStatus(userId, job.id);
    expect(status).toMatchObject({ state: "draining", step: "draining" });
    expect(status.items[0]).toMatchObject({ state: "pending", error: null });
    expect(await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, project.id)).get()).toBeTruthy();
  });

  it("does not start removing when the lease was lost while connecting", async () => {
    const job = await requestProjectCleanup(userId, project.id);
    await ctx.db.update(schema.cleanupJobs).set({ notBefore: new Date(Date.now() - 1000) }).where(eq(schema.cleanupJobs.id, job.id));
    const script = vi.fn(async () => ({ code: 0, stdout: "uid=1\nhome=/home/cleanup\n", stderr: "" }));
    await runCleanupOnce({
      connect: async () => {
        await ctx.db.update(schema.cleanupJobs).set({ leaseOwner: "another-worker" }).where(eq(schema.cleanupJobs.id, job.id));
        return { script, close: vi.fn() } as unknown as NestSession;
      },
      closeTerminals: async () => {},
      unitDir: "/tmp/units",
    });
    // Only the home folder probe ran.
    expect(script).toHaveBeenCalledTimes(1);
  });

  it("does not delete a user's data or call GitHub uninstall on failed account cleanup", async () => {
    const job = await requestAccountCleanup(userId, "Cleanup User", "Cleanup User");
    await ctx.db.update(schema.cleanupJobs).set({ notBefore: new Date(Date.now() - 1000) }).where(eq(schema.cleanupJobs.id, job.id));
    const failedSession = {
      script: vi.fn(async () => ({ code: 44, stdout: "", stderr: "stop failed" })),
      close: vi.fn(),
    } as unknown as NestSession;
    await runCleanupOnce({ connect: async () => failedSession, closeTerminals: async () => {}, unitDir: "/tmp/units" });
    expect((await getCleanupStatus(userId, job.id)).state).toBe("failed");
    expect(await ctx.db.select().from(schema.users).where(eq(schema.users.id, userId)).get()).toBeTruthy();
    expect(await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, project.id)).get()).toBeTruthy();
  });

  it("keeps a live deployment blocking cleanup after the drain", async () => {
    const deployment = await enqueueDeployment(project, { env: "production", source: "manual", branch: "live" });
    await ctx.db.update(schema.jobs).set({ state: "running", lockedBy: "worker" }).where(eq(schema.jobs.deploymentId, deployment.id));
    const job = await requestProjectCleanup(userId, project.id);
    const connect = vi.fn();
    await runCleanupOnce({ connect, closeTerminals: async () => {}, unitDir: "/tmp/units" }, new Date(job.notBefore.getTime() + 1));
    expect(connect).not.toHaveBeenCalled();
    expect((await getCleanupStatus(userId, job.id)).step).toBe("waiting_for_deployments");
  });

  it("requires explicit verified-idle recovery for an interrupted executor", async () => {
    const job = await requestProjectCleanup(userId, project.id);
    await ctx.db.update(schema.cleanupJobs).set({ state: "running", leaseOwner: "lost-worker", leaseUntil: new Date(Date.now() - 1000) }).where(eq(schema.cleanupJobs.id, job.id));
    await expect(retryCleanup(userId, job.id)).rejects.toMatchObject({ status: 409 });
    const recovered = await retryCleanup(userId, job.id, true);
    expect(recovered.state).toBe("draining");
  });

  it("deletes project records only after the verified remote step completes", async () => {
    const job = await requestProjectCleanup(userId, project.id);
    const session = { script: async (script: string) => ({ code: 0, stdout: script.includes('echo "uid=') ? "uid=1\nhome=/home/cleanup\n" : "EGG_CLEANUP_WARNING: Shared data preserved\n", stderr: "" }), close: vi.fn() } as unknown as NestSession;
    await runCleanupOnce({ connect: async () => session, closeTerminals: async () => {}, unitDir: "/tmp/units" }, new Date(job.notBefore.getTime() + 1));
    expect((await getCleanupStatus(userId, job.id)).state).toBe("done");
    expect(await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, project.id)).get()).toBeUndefined();
  });
  it("keeps account records after partial success and retries only unfinished targets", async () => {
    const second = await createProject(userId, { serverId: server.id, repoUrl: "https://github.com/a/c", runtime: "node", name: "Second", slug: "cleanup-two", port: 3001 });
    const job = await requestAccountCleanup(userId, "Cleanup User", "Cleanup User");
    let failSecond = true;
    const removed: string[] = [];
    const session = { script: async (script: string) => {
      if (script.includes('echo "uid=')) return { code: 0, stdout: "uid=1\nhome=/home/cleanup\n", stderr: "" };
      if (script.includes("cleanup-two") && failSecond) return { code: 45, stdout: "", stderr: "service stop failed" };
      removed.push(script.includes("cleanup-two") ? "second" : "first");
      return { code: 0, stdout: "", stderr: "" };
    }, close: vi.fn() } as unknown as NestSession;
    const deps = { connect: async () => session, closeTerminals: async () => {}, unitDir: "/tmp/units" };
    await runCleanupOnce(deps, new Date(job.notBefore.getTime() + 1));
    const failed = await getCleanupStatus(userId, job.id);
    expect(failed.state).toBe("failed");
    expect(failed.items.find((item) => item.projectId === project.id)?.state).toBe("done");
    expect(failed.items.find((item) => item.projectId === second.id)?.state).toBe("failed");
    expect(await ctx.db.select().from(schema.users).where(eq(schema.users.id, userId)).get()).toBeTruthy();
    const retry = await retryCleanup(userId, job.id);
    failSecond = false;
    await runCleanupOnce(deps, new Date(retry.notBefore.getTime() + 1));
    expect(removed).toEqual(["first", "second"]);
    expect(await ctx.db.select().from(schema.users).where(eq(schema.users.id, userId)).get()).toBeUndefined();
  });

  it("finishes account removal and transfers organization ownership after remote cleanup", async () => {
    const successor = await upsertUser({ id: "cleanup-successor", name: "Successor", email: null, slackId: null });
    const { id: orgId } = await createOrganization(userId, "Cleanup organization");
    await ctx.db.insert(schema.orgMembers).values({ orgId, userId: successor.id, role: "member", createdAt: new Date() });
    const job = await requestAccountCleanup(userId, "Cleanup User", "Cleanup User");
    const session = {
      script: async (script: string) => ({
        code: 0, stdout: script.includes('echo "uid=') ? "uid=1\nhome=/home/cleanup\n" : "", stderr: "",
      }),
      close: vi.fn(),
    } as unknown as NestSession;
    await runCleanupOnce({ connect: async () => session, closeTerminals: async () => {}, unitDir: "/tmp/units" },
      new Date(job.notBefore.getTime() + 1));

    expect(await ctx.db.select().from(schema.users).where(eq(schema.users.id, userId)).get()).toBeUndefined();
    expect(await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId)).get())
      .toMatchObject({ ownerId: successor.id });
    expect(await ctx.db.select().from(schema.orgMembers).where(eq(schema.orgMembers.orgId, orgId)))
      .toMatchObject([{ userId: successor.id, role: "owner" }]);
  });

  it("refuses to schedule remote cleanup for the last administrator", async () => {
    vi.stubEnv("SECURITY_REPORT_ADMIN_ID", "");
    try {
      await ctx.db.insert(schema.instanceAdmins).values({ userId, grantedAt: new Date() });

      await expect(requestAccountCleanup(userId, "Cleanup User", "Cleanup User")).rejects.toMatchObject({ status: 409 });

      expect(await ctx.db.select().from(schema.cleanupJobs)).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("account cleanup with databases", () => {
  async function addDatabase() {
    await ctx.db.insert(schema.databases).values({
      id: "cleanup-db", userId, serverId: server.id, projectId: project.id, name: "cleanup-db", engine: "postgres",
      version: "17", passwordEnc: "sealed", hostPort: 15432, envName: "DATABASE_URL", state: "running",
      createdAt: new Date(), updatedAt: new Date(),
    });
  }

  it("is refused while a database exists, so its record and password are kept", async () => {
    await addDatabase();
    await expect(requestAccountCleanup(userId, "Cleanup User", "Cleanup User")).rejects.toMatchObject({
      status: 409, message: expect.stringContaining("database"),
    });
    expect(await ctx.db.select().from(schema.cleanupJobs)).toHaveLength(0);
  });

  it("stops before removing anything when a queued job finds a database", async () => {
    const job = await requestAccountCleanup(userId, "Cleanup User", "Cleanup User");
    // A job queued before this check existed.
    await addDatabase();
    await ctx.db.update(schema.cleanupJobs).set({ notBefore: new Date(Date.now() - 1000) }).where(eq(schema.cleanupJobs.id, job.id));
    const connect = vi.fn();
    await runCleanupOnce({ connect, closeTerminals: async () => {}, unitDir: "/tmp/units" });
    expect(connect).not.toHaveBeenCalled();
    expect(await getCleanupStatus(userId, job.id)).toMatchObject({ state: "failed", error: expect.stringContaining("database") });
    expect(await ctx.db.select().from(schema.databases)).toHaveLength(1);
  });
});
