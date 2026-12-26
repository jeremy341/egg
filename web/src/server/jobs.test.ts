import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import type { PipelineDeps } from "@/server/deploy/pipeline";
import {
  claimNextJob,
  countOrphanedJobs,
  recoverStaleJobs,
  runClaimedJob,
  startWorker,
  drainWorker,
  stopWorkerOnSignals,
  type Job,
} from "@/server/jobs";
import { clearNotifications, setNotifications } from "@/server/notify";
import { cancelDeployment, createProject, deployBranch, type ProjectRow } from "@/server/projects";
import { connectToServer, createServer, getServerForUser } from "@/server/servers";
import { fakeBuilder, freePort, containerReadyFacts, installFakeContainerBuild, installFakeSystemd, nodeApp } from "@/server/test/fake-nest";
import { useFreshDb } from "@/server/test/db";
import { linuxTestHostAvailable, startMockSsh, type MockSsh } from "@/server/test/mock-ssh";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
let serverId: string;
let a: ProjectRow;
let b: ProjectRow;

const base = {
  repoUrl: "https://github.com/example/demo",
  runtime: "node" as const,
  startCommand: "node server.js",
};

beforeAll(async () => {
  ctx = await useFreshDb();
  userId = (await upsertUser({ id: "u1", name: "Sam", email: null, slackId: null })).id;
  serverId = (await createServer(userId, "sam-r")).id;
  a = await createProject(userId, { ...base, serverId, name: "Alpha", port: 3001 });
  b = await createProject(userId, { ...base, serverId, name: "Beta", port: 3002 });
});
afterAll(async () => {
  await ctx.cleanup();
});

describe("queue", () => {
  // Each test records the deployments it queued. afterEach finishes only those jobs, so a test
  // never relies on rows an earlier test left behind, and never touches another test's rows.
  let ownDeploymentIds: string[] = [];
  async function queueDeploy(projectId: string, branchName?: string) {
    const dep = await deployBranch(userId, projectId, branchName);
    ownDeploymentIds.push(dep.id);
    return dep;
  }
  afterEach(async () => {
    const ids = ownDeploymentIds;
    ownDeploymentIds = [];
    if (ids.length > 0) {
      await ctx.db.update(schema.jobs).set({ state: "done" }).where(inArray(schema.jobs.deploymentId, ids));
    }
  });

  it("claims jobs oldest first and never twice", async () => {
    const first = await queueDeploy(a.id);
    const second = await queueDeploy(b.id);
    const [x, y] = await Promise.all([claimNextJob("w1"), claimNextJob("w2")]);
    expect(x).toBeTruthy();
    expect(y).toBeTruthy();
    expect(x!.id).not.toBe(y!.id);
    expect([x!.deploymentId, y!.deploymentId].sort()).toEqual([first.id, second.id].sort());
    expect(await claimNextJob("w3")).toBeNull();
  });

  it("runs one job per project at a time", async () => {
    const one = await queueDeploy(a.id);
    const two = await queueDeploy(a.id);
    const claimed = await claimNextJob("w1");
    expect(claimed?.deploymentId).toBe(one.id);
    // The second Alpha job must wait while the first is running.
    expect(await claimNextJob("w2")).toBeNull();

    await ctx.db.update(schema.jobs).set({ state: "done" }).where(eq(schema.jobs.id, claimed!.id));
    expect((await claimNextJob("w2"))?.deploymentId).toBe(two.id);
  });

  it("skips a blocked queue prefix so an idle project's job can run", async () => {
    for (let i = 0; i < 26; i++) await queueDeploy(a.id, `blocked-${i}`);
    const idle = await queueDeploy(b.id, "idle-project");
    const first = await claimNextJob("prefix-blocker");
    expect(first).toBeTruthy();
    const next = await claimNextJob("idle-worker");
    expect(next?.deploymentId).toBe(idle.id);
  });

  it("does not leave a deployment unfinished when its pipeline throws", async () => {
    const dep = await queueDeploy(a.id);
    const job = (await claimNextJob("w1"))!;
    const spy = vi.spyOn(ctx.db, "select").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    try {
      await runClaimedJob(job, {} as PipelineDeps);
    } finally {
      spy.mockRestore();
    }
    const row = await ctx.db.select().from(schema.deployments).where(eq(schema.deployments.id, dep.id)).get();
    expect(row?.state).toBe("error");
    expect(row?.error).toBe("Egg hit an internal error while running this deployment. Deploy again.");
    expect(row?.finishedAt).toBeInstanceOf(Date);
  });

  it("announces a failure Egg hit itself like any other", async () => {
    const url = "https://discord.com/api/webhooks/123456789012345678/abc_DEF-123";
    await setNotifications(userId, a.id, { url, on: "failures" });
    await queueDeploy(a.id);
    const sent = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 204 }));
    const job = (await claimNextJob("w1"))!;
    const spy = vi.spyOn(ctx.db, "select").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    try {
      await runClaimedJob(job, {} as PipelineDeps);
    } finally {
      spy.mockRestore();
    }
    try {
      await vi.waitFor(() => expect(sent.mock.calls.map(([, init]) => String(init?.body))).toEqual([expect.stringContaining("internal error")]));
    } finally {
      sent.mockRestore();
      await clearNotifications(userId, a.id);
    }
  });

  it("does not run a canceled deployment", async () => {
    const dep = await queueDeploy(b.id);
    await cancelDeployment(userId, dep.id);
    expect(await claimNextJob("w1")).toBeNull();
    const row = await ctx.db.select().from(schema.deployments).where(eq(schema.deployments.id, dep.id)).get();
    expect(row?.state).toBe("canceled");
  });

  it("keeps jobs from a stopped worker blocking until manual confirmation", async () => {
    const dep = await deployBranch(userId, a.id);
    const job = await claimNextJob("dead-worker");
    expect(job).toBeTruthy();
    await ctx.db
      .update(schema.deployments)
      .set({ state: "building" })
      .where(eq(schema.deployments.id, dep.id));

    expect(await countOrphanedJobs("dead-worker")).toBe(1);
    const row = await ctx.db.select().from(schema.deployments).where(eq(schema.deployments.id, dep.id)).get();
    expect(row?.state).toBe("building");
    expect(await claimNextJob("replacement-worker")).toBeNull();
  });

  it("keeps expired leases blocking until an operator confirms remote work stopped", async () => {
    const dep = await deployBranch(userId, b.id);
    const job = await claimNextJob("slow");
    await ctx.db
      .update(schema.jobs)
      .set({ lockedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) })
      .where(eq(schema.jobs.id, job!.id));
    expect(await recoverStaleJobs()).toBe(1);
    const row = await ctx.db.select().from(schema.deployments).where(eq(schema.deployments.id, dep.id)).get();
    expect(row?.state).toBe("queued");
    expect(await claimNextJob("replacement-worker")).toBeNull();
  });

  it("counts a running job with no lock time as stale", async () => {
    // Earlier tests in this file deliberately leave running jobs behind; clear them
    // so this test can claim its own job on the same project.
    await ctx.db.update(schema.jobs).set({ state: "done" });
    const dep = await queueDeploy(b.id);
    const job = await claimNextJob("unlocked");
    expect(job).toBeTruthy();
    await ctx.db
      .update(schema.jobs)
      .set({ lockedAt: null })
      .where(eq(schema.jobs.id, job!.id));
    expect(await recoverStaleJobs()).toBe(1);
    const row = await ctx.db.select().from(schema.deployments).where(eq(schema.deployments.id, dep.id)).get();
    expect(row?.state).toBe("queued");
    // The fix must not simply count every running row: a healthy lease is not stale.
    await ctx.db.update(schema.jobs).set({ lockedAt: new Date() }).where(eq(schema.jobs.id, job!.id));
    expect(await recoverStaleJobs()).toBe(0);
  });
});

// Ceiling for the deployment to settle, and the per-test timeout that leaves room above it
// for setup (mock host, project creation) and the assertions.
const DEPLOY_SETTLE_CEILING_MS = 90_000;
const WORKER_TEST_TIMEOUT_MS = 120_000;

/** Polls the deployment until it is ready or failed; the error carries the last observed state. */
async function waitForDeploymentSettled(deploymentId: string): Promise<string> {
  const started = Date.now();
  let last = "no row read yet";
  while (Date.now() - started < DEPLOY_SETTLE_CEILING_MS) {
    const row = await ctx.db.select().from(schema.deployments).where(eq(schema.deployments.id, deploymentId)).get();
    last = row ? row.state : "deployment row missing";
    if (last === "ready" || last === "error") return last;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(
    `Timed out after ${DEPLOY_SETTLE_CEILING_MS}ms waiting for deployment ${deploymentId} to become ready or error; last observed state: ${last}`,
  );
}

describe.skipIf(!linuxTestHostAvailable())("worker", () => {
  let mock: MockSsh;

  afterAll(async () => {
    await mock?.stop();
  });

  it("picks up a queued deployment and takes it live", async () => {
    // A real mock Nest, authorised for a fresh server's key.
    const srv = await createServer(userId, "sam-w", { host: "127.0.0.1", port: 1 });
    mock = await startMockSsh({ authorizedKeys: [srv.publicKey] });
    installFakeSystemd(mock);
    installFakeContainerBuild(mock);
    await ctx.db.update(schema.servers).set({ port: mock.port, hostKeyFingerprint: mock.hostKeyFingerprint }).where(eq(schema.servers.id, srv.id));
    const refreshed = await getServerForUser(userId, srv.id);

    const project = await createProject(userId, {
      ...base,
      serverId: refreshed.id,
      name: "Worker Demo",
      port: await freePort(),
    });
    const dep = await deployBranch(userId, project.id);

    const deps: PipelineDeps = {
      preflight: () => async () => containerReadyFacts,
      lockPollMs: 50,
      sourceBuild: fakeBuilder(() => nodeApp("worker")),
      connect: connectToServer,
      unitDir: `${mock.home}/units`,
      healthTimeoutSeconds: 8,
    };
    const worker = startWorker({ pollMs: 100, deps, onError: (e) => { throw e; } });

    let state: string;
    try {
      state = await waitForDeploymentSettled(dep.id);
    } finally {
      await worker.stop();
    }

    expect(state).toBe("ready");
    const job = await ctx.db.select().from(schema.jobs).where(eq(schema.jobs.deploymentId, dep.id)).get();
    expect(job?.state).toBe("done");
    // The deploy runs through the mock WSL and SSH stack, whose speed depends on machine load.
    // This test gets its own ceiling because the suite default (20s) is shorter than the wait below.
  }, WORKER_TEST_TIMEOUT_MS);
});

describe("worker shutdown support", () => {
  it("reports unfinished job ids and aborts in-flight jobs before a forced exit", async () => {
    const job = { id: "shutdown-job", deploymentId: "shutdown-dep", lockedBy: "shutdown-worker" } as Job;
    let claimed = false;
    let markProcessing!: (id: string) => void;
    const processing = new Promise<string>((resolve) => {
      markProcessing = resolve;
    });
    let releaseProcess!: () => void;
    const processGate = new Promise<void>((resolve) => {
      releaseProcess = resolve;
    });
    let markAborted!: () => void;
    const aborted = new Promise<void>((resolve) => {
      markAborted = resolve;
    });

    const worker = startWorker({
      workerId: "shutdown-test",
      pollMs: 60_000,
      monitorMs: 0,
      statusMs: 0,
      workerOps: {
        claimNextJob: async () => {
          if (claimed) return null;
          claimed = true;
          return job;
        },
        runClaimedJob: async (claimedJob, _deps, signal) => {
          markProcessing(claimedJob.id);
          if (signal?.aborted) markAborted();
          else signal?.addEventListener("abort", () => markAborted(), { once: true });
          await processGate;
        },
      },
    });

    try {
      expect(await processing).toBe(job.id);
      expect(worker.unfinishedJobIds()).toEqual([job.id]);
      expect(worker.workerId).toBe("shutdown-test");
      // The deadline path in worker/index.ts uses these two operations to log the
      // stranded jobs and stop their lease watchers before process.exit.
      worker.abort();
      await aborted;
    } finally {
      releaseProcess();
      await worker.stop();
    }
    expect(worker.unfinishedJobIds()).toEqual([]);
  });
});

describe("shutting the worker down", () => {
  /** A worker whose one job only ends some time after it is aborted, as a real pipeline cleaning up does. */
  function slowCleanup() {
    let cleanedUp = false;
    let abort!: () => void;
    const job = new Promise<void>((resolve) => { abort = () => void setTimeout(() => { cleanedUp = true; resolve(); }, 50); });
    return { worker: { stop: () => job, abort: () => abort(), unfinishedJobIds: () => ["j1"] }, cleanedUp: () => cleanedUp };
  }

  it("waits for an aborted job to clean up before it returns", async () => {
    const t = slowCleanup();
    await drainWorker(t.worker, { graceMs: 1, cleanupMs: 5_000 });
    expect(t.cleanedUp()).toBe(true);
  });

  it("lets the embedded worker finish before the handler that exits the web app runs", async () => {
    const proc = new EventEmitter();
    const t = slowCleanup();
    const t0 = { ...t.worker, stop: async () => { t.worker.abort(); await t.worker.stop(); } };
    let exitedAfterCleanup: boolean | undefined;
    proc.on("SIGTERM", () => { exitedAfterCleanup = t.cleanedUp(); });
    stopWorkerOnSignals(t0, proc as unknown as NodeJS.Process);
    proc.emit("SIGTERM");
    await vi.waitFor(() => expect(exitedAfterCleanup).toBe(true));
  });

  it("is given longer than Docker's ten seconds in compose.yaml", () => {
    const compose = readFileSync(new URL("../../../compose.yaml", import.meta.url), "utf8");
    const worker = compose.slice(compose.indexOf("\n  worker:"), compose.indexOf("\n  caddy:"));
    expect(Number(/stop_grace_period: (\d+)s/.exec(worker)?.[1])).toBeGreaterThanOrEqual(60);
  });
});
