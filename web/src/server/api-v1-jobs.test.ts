import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { desc, eq } from "drizzle-orm";
import type { Principal, Scope } from "@/server/api-tokens";
import { callEndpoint, ENDPOINTS } from "@/server/api-v1";
import { JOBS_ENDPOINTS } from "@/server/api-v1-jobs";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { JOB_RUN_CHANGED_EXIT } from "@/server/deploy/jobs-remote";
import { createProject, deployBranch } from "@/server/projects";
import { createServer, withServerSession } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

vi.mock("@/server/servers", async (original) => {
  const real = await original<typeof import("@/server/servers")>();
  return { ...real, withServerSession: vi.fn() };
});

const JOB = "11111111-1111-4111-8111-111111111111";
const THEIR_JOB = "22222222-2222-4222-8222-222222222222";

/** The status J<n>_ lines that a job with one successful run prints. */
const statusOutput = [
  "J0_LoadState=loaded",
  "J0_ActiveState=inactive",
  "J0_Result=success",
  "J0_ExecMainStatus=0",
  "J0_TimerActiveState=active",
  "J0_LastEnd=1794571200",
].join("\n");

const fakeSession = () => ({
  script: vi.fn(async (command: string) => {
    if (command.includes("uid=$(id -u)")) {
      return { code: 0, stdout: "uid=0\nhome=/home/test\nsystemd_state=running\n", stderr: "" };
    }
    if (command.includes("systemctl show")) return { code: 0, stdout: statusOutput, stderr: "" };
    if (command.includes("journalctl")) return { code: 0, stdout: "first line\nsecond line\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  }),
});

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let ownerId: string;
let outsiderId: string;
let projectId: string;
let theirProjectId: string;
let deploymentId: string;

const principal = (userId: string, scopes: Scope[]): Principal => ({ userId, tokenId: "test-token", scopes });
const endpoint = (id: string) => {
  const found = JOBS_ENDPOINTS.find((entry) => entry.id === id);
  expect(found, `endpoint ${id} exists`).toBeDefined();
  if (!found) throw new Error(`Missing endpoint ${id}`);
  return found;
};
const call = (id: string, p: Principal, raw: unknown) => callEndpoint(p, endpoint(id), raw);
const reader = () => principal(ownerId, ["jobs:read"]);
const writer = () => principal(ownerId, ["jobs:read", "jobs:write"]);

beforeAll(async () => {
  ctx = await useFreshDb();
  ownerId = (await upsertUser({ id: "jobs-api-owner", name: "Owner", email: null, slackId: null })).id;
  outsiderId = (await upsertUser({ id: "jobs-api-outsider", name: "Outsider", email: null, slackId: null })).id;
  const serverId = (await createServer(ownerId, "api-owner")).id;
  const theirServerId = (await createServer(outsiderId, "api-outsider")).id;
  projectId = (
    await createProject(ownerId, {
      serverId,
      name: "Jobs API App",
      slug: "jobs-api-app",
      repoUrl: "https://github.com/sam/jobs-api.git",
      runtime: "node",
      port: 3801,
    })
  ).id;
  theirProjectId = (
    await createProject(outsiderId, {
      serverId: theirServerId,
      name: "Hidden App",
      slug: "hidden-jobs-api",
      repoUrl: "https://github.com/out/hidden.git",
      runtime: "node",
      port: 3802,
    })
  ).id;
  deploymentId = (await deployBranch(ownerId, projectId)).id;

  const now = new Date("2026-01-02T03:04:05.000Z");
  await ctx.db.insert(schema.scheduledJobs).values([
    {
      id: JOB,
      projectId,
      name: "Nightly clean-up",
      schedule: "0 3 * * *",
      command: "node scripts/prune.js",
      enabled: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: THEIR_JOB,
      projectId: theirProjectId,
      name: "Hidden job",
      schedule: "0 4 * * *",
      command: "echo hidden",
      enabled: true,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  // deployBranch already left a queued deployment job for this project; that is
  // the queue row get_job_run reports alongside the scheduled-job status.
  const queued = await ctx.db.select().from(schema.jobs).where(eq(schema.jobs.deploymentId, deploymentId)).get();
  expect(queued).toMatchObject({ projectId, state: "queued" });
});

afterAll(async () => {
  await ctx.cleanup();
});

beforeEach(() => {
  vi.mocked(withServerSession).mockReset();
  vi.mocked(withServerSession).mockImplementation(async (_server, fn) => fn(fakeSession() as never));
});

describe("the jobs endpoint list", () => {
  it("has the main operations plus unique scheduled-job log and timer controls", () => {
    expect(JOBS_ENDPOINTS.map((ep) => ep.id)).toEqual([
      "get_job",
      "get_job_run",
      "get_job_run_logs",
      "run_job",
      "update_job",
      "cancel_job_run",
      "replace_job_steps",
      "get_scheduled_job_logs",
      "cancel_scheduled_job",
    ]);
  });

  it("describes each endpoint as an HTTP route with the right scope and behaviour", () => {
    expect(endpoint("get_job")).toMatchObject({
      method: "GET",
      path: "/projects/{projectId}/jobs/{jobId}",
      scope: "jobs:read",
      bucket: "read",
      readOnly: true,
    });
    expect(endpoint("get_job_run")).toMatchObject({
      method: "GET",
      path: "/projects/{projectId}/jobs/{jobId}/runs/{runId}",
      scope: "jobs:read",
      bucket: "ssh",
      readOnly: true,
    });
    expect(endpoint("get_job_run_logs")).toMatchObject({
      method: "GET",
      path: "/projects/{projectId}/jobs/{jobId}/runs/{runId}/logs",
      scope: "jobs:read",
      bucket: "ssh",
      untrusted: true,
    });
    expect(endpoint("run_job")).toMatchObject({
      method: "POST",
      path: "/projects/{projectId}/jobs/{jobId}/run",
      scope: "jobs:write",
      destructive: true,
    });
    expect(endpoint("update_job")).toMatchObject({ method: "PATCH", scope: "jobs:write" });
    expect(endpoint("cancel_job_run")).toMatchObject({
      method: "POST",
      path: "/projects/{projectId}/jobs/{jobId}/runs/{runId}/cancel",
      scope: "jobs:write",
      destructive: true,
    });
    expect(endpoint("replace_job_steps")).toMatchObject({
      method: "PUT",
      path: "/projects/{projectId}/jobs/{jobId}/steps",
      scope: "jobs:write",
    });
    expect(endpoint("get_scheduled_job_logs")).toMatchObject({
      method: "GET",
      path: "/projects/{projectId}/jobs/{jobId}/logs",
      scope: "jobs:read",
      untrusted: true,
    });
    expect(endpoint("cancel_scheduled_job")).toMatchObject({
      method: "POST",
      path: "/projects/{projectId}/jobs/{jobId}/cancel",
      scope: "jobs:write",
      destructive: true,
    });
  });

  it("validates inputs before doing any remote work", () => {
    const tooManySteps = Array.from({ length: 21 }, (_, index) => ({ command: `echo ${index}` }));
    const cases: [string, unknown][] = [
      ["get_job", { projectId: "P", jobId: "" }],
      ["get_job_run", { projectId: "P", jobId: JOB, runId: "x".repeat(101) }],
      ["get_job_run_logs", { projectId: "P", jobId: JOB, runId: JOB, extra: 1 }],
      ["run_job", { projectId: "P", jobId: JOB, confirmName: "Nightly clean-up", stray: true }],
      ["update_job", { projectId: "P", jobId: JOB, command: "" }],
      ["cancel_job_run", { projectId: "P", jobId: JOB, runId: "" }],
      ["replace_job_steps", { projectId: "P", jobId: JOB, steps: [] }],
      ["replace_job_steps", { projectId: "P", jobId: JOB, steps: tooManySteps }],
    ];
    for (const [id, raw] of cases) {
      expect(() => endpoint(id).input.parse(raw), id).toThrow();
    }
    expect(withServerSession).not.toHaveBeenCalled();
  });

});

describe("job definition endpoints", () => {
  it("reads only the caller's job", async () => {
    await expect(call("get_job", reader(), { projectId, jobId: JOB })).resolves.toMatchObject({
      job: {
        id: JOB,
        name: "Nightly clean-up",
        command: "node scripts/prune.js",
        schedule: "0 3 * * *",
        enabled: true,
      },
    });
    await expect(call("get_job", reader(), { projectId, jobId: THEIR_JOB })).rejects.toMatchObject({ status: 404 });
  });

  it("changes a job only after the container install succeeds", async () => {
    const result = await call("update_job", writer(), { projectId, jobId: JOB, enabled: false });
    expect(result).toMatchObject({ job: { id: JOB, enabled: false } });
    const row = await ctx.db.select().from(schema.scheduledJobs).where(eq(schema.scheduledJobs.id, JOB)).get();
    expect(row?.enabled).toBe(false);
    expect(withServerSession).toHaveBeenCalledTimes(1);
  });

  it("refuses an empty patch", async () => {
    await expect(call("update_job", writer(), { projectId, jobId: JOB })).rejects.toMatchObject({ status: 400 });
  });

  it("starts a job only with the exact name as confirmation", async () => {
    await expect(call("run_job", writer(), { projectId, jobId: JOB, confirmName: "wrong" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(call("run_job", writer(), { projectId, jobId: JOB, confirmName: "Nightly clean-up" })).resolves.toEqual({
      jobId: JOB,
      started: true,
      runId: null,
      alreadyRunning: false,
    });
    expect(withServerSession).toHaveBeenCalled();
  });

  it("replaces the single Egg command with the one step supplied", async () => {
    const result = await call("replace_job_steps", writer(), {
      projectId,
      jobId: JOB,
      steps: [{ name: "prune", command: "node scripts/prune.js --days 7" }],
    });
    expect(result).toMatchObject({
      job: { id: JOB, command: "node scripts/prune.js --days 7" },
      steps: [{ name: "prune", command: "node scripts/prune.js --days 7" }],
    });
    const row = await ctx.db.select().from(schema.scheduledJobs).where(eq(schema.scheduledJobs.id, JOB)).get();
    expect(row?.command).toBe("node scripts/prune.js --days 7");
  });

  it("stores multiple ordered steps and the schedule's IANA time zone", async () => {
    const updated = await call("update_job", writer(), {
      projectId,
      jobId: JOB,
      timeZone: "Europe/Berlin",
      steps: ["node scripts/prepare.js", "node scripts/prune.js"],
    });
    expect(updated).toMatchObject({
      job: {
        timeZone: "Europe/Berlin",
        steps: ["node scripts/prepare.js", "node scripts/prune.js"],
      },
    });
    const row = await ctx.db.select().from(schema.scheduledJobs).where(eq(schema.scheduledJobs.id, JOB)).get();
    expect(JSON.parse(row!.steps)).toEqual(["node scripts/prepare.js", "node scripts/prune.js"]);
  });
});

describe("job run endpoints", () => {
  it("returns persisted invocation history with systemd run ids", async () => {
    const runId = "0123456789abcdef0123456789abcdef";
    const startedAt = new Date("2026-01-02T03:04:05.000Z");
    await ctx.db.insert(schema.scheduledJobRuns).values({
      id: `${JOB}:${runId}`,
      jobId: JOB,
      invocationId: runId,
      startedAt,
      endedAt: new Date(startedAt.getTime() + 1_000),
      state: "succeeded",
      exitCode: 0,
      exitStatus: "0",
      cancelRequestedAt: null,
      createdAt: startedAt,
      updatedAt: startedAt,
    });
    const listRuns = ENDPOINTS.find((entry) => entry.id === "list_job_runs");
    expect(listRuns).toBeDefined();
    const result = await callEndpoint(reader(), listRuns!, { projectId, jobId: JOB });
    expect(result).toMatchObject({
      jobId: JOB,
      runs: [expect.objectContaining({ runId, state: "succeeded", exitCode: 0 })],
    });
  });

  it("returns the live status and the project's queued deployment job under the job's id", async () => {
    const result = await call("get_job_run", reader(), { projectId, jobId: JOB, runId: JOB });
    expect(result).toMatchObject({
      run: {
        id: JOB,
        jobId: JOB,
        state: "ok",
        exitCode: null,
        lastEndedAt: new Date(1794571200 * 1000).toISOString(),
        armed: true,
        deploymentJob: { type: "deploy", state: "queued" },
      },
    });
  });

  it("does not pretend an unknown run id is addressable", async () => {
    await expect(
      call("get_job_run", reader(), {
        projectId,
        jobId: JOB,
        runId: "abcdef0123456789abcdef0123456789",
      })
    ).rejects.toMatchObject({ status: 404 });
  });

  it("reads the job's recent output and echoes the run id", async () => {
    const result = await call("get_job_run_logs", reader(), { projectId, jobId: JOB, runId: JOB });
    expect(result).toEqual({ jobId: JOB, runId: JOB, lines: ["first line", "second line"] });
  });

  it("pauses the timer instead of claiming to kill a live run", async () => {
    await ctx.db.update(schema.scheduledJobs).set({ enabled: true }).where(eq(schema.scheduledJobs.id, JOB));
    const result = await call("cancel_job_run", writer(), { projectId, jobId: JOB, runId: JOB });
    expect(result).toMatchObject({ jobId: JOB, runId: JOB, canceled: false, paused: true, job: { enabled: false } });
    const row = await ctx.db.select().from(schema.scheduledJobs).where(eq(schema.scheduledJobs.id, JOB)).get();
    expect(row?.enabled).toBe(false);
  });
});

describe("cancelling one run", () => {
  const runId = "0123456789abcdef0123456789abcdef";
  const startedAt = new Date("2026-01-02T03:00:00.000Z");
  const scripts: string[] = [];
  const cancel = () => call("cancel_job_run", writer(), { projectId, jobId: JOB, runId });
  const stored = () => ctx.db.select().from(schema.scheduledJobRuns).where(eq(schema.scheduledJobRuns.invocationId, runId)).get();
  const stops = () => scripts.filter((script) => script.includes("systemctl stop"));

  /**
   * A container running that invocation. It answers the stop request with `stop`; once that is
   * RUN_CANCELLED, its history shows the invocation ended by SIGTERM, as systemd would.
   */
  async function arrange(state: "running" | "succeeded", stop = { code: 0, stdout: "RUN_CANCELLED\n" }) {
    scripts.length = 0;
    let stopped = false;
    const session = fakeSession();
    const usual = session.script.getMockImplementation()!;
    session.script.mockImplementation(async (command: string) => {
      scripts.push(command);
      if (command.includes("systemctl stop")) {
        stopped = stop.stdout.startsWith("RUN_CANCELLED");
        return { ...stop, stderr: "" };
      }
      if (!command.includes("CURRENT|")) return usual(command);
      const history = stopped
        ? `${(Date.now() / 1000 + 1).toFixed(6)} host egg: EGG_JOB_RUN_END:${runId}:signal:killed:TERM\n`
        : `CURRENT|active|${runId}|success|0\n`;
      return { code: 0, stdout: history, stderr: "" };
    });
    vi.mocked(withServerSession).mockImplementation(async (_server, fn) => fn(session as never));
    await ctx.db.update(schema.scheduledJobs).set({ enabled: true }).where(eq(schema.scheduledJobs.id, JOB));
    await ctx.db.delete(schema.scheduledJobRuns).where(eq(schema.scheduledJobRuns.jobId, JOB));
    await ctx.db.insert(schema.scheduledJobRuns).values({
      id: `${JOB}:${runId}`, jobId: JOB, invocationId: runId, startedAt, state, createdAt: startedAt, updatedAt: startedAt,
    });
  }

  it("asks systemd to stop that invocation and leaves the timer armed", async () => {
    await arrange("running");
    await expect(cancel()).resolves.toMatchObject({ run: { runId, state: "cancelled" } });
    expect(stops()).toHaveLength(1);
    expect(stops()[0]).toContain(runId);
    expect((await ctx.db.select().from(schema.scheduledJobs).where(eq(schema.scheduledJobs.id, JOB)).get())?.enabled).toBe(true);
    const entry = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "job.run.cancel")).orderBy(desc(schema.auditLog.id)).get();
    expect(JSON.parse(entry!.meta!)).toMatchObject({ run: runId, via: "api", token: "test-token" });
  });

  it("returns a finished run as it is, without touching the container's unit", async () => {
    await arrange("succeeded");
    await expect(cancel()).resolves.toMatchObject({ run: { runId, state: "succeeded" } });
    expect(stops()).toEqual([]);
  });

  it("reports a newer invocation as a conflict and drops its own claim", async () => {
    await arrange("running", { code: JOB_RUN_CHANGED_EXIT, stdout: "RUN_CHANGED\n" });
    await expect(cancel()).rejects.toMatchObject({ status: 409 });
    expect((await stored())?.cancelRequestedAt).toBeNull();
  });

  it("does not record a cancellation that systemd did not confirm", async () => {
    await arrange("running", { code: 0, stdout: "something else\n" });
    await expect(cancel()).rejects.toMatchObject({ status: 502 });
    expect((await stored())?.cancelRequestedAt).toBeNull();
  });
});
