import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { setNotifications } from "@/server/notify";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import {
  createJobFailureAlertCursor,
  evaluateJobFailureAlerts,
} from "@/server/monitor-job-alerts";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let projectId: string;
let jobId: string;

const baseTime = new Date("2026-06-01T10:00:00.000Z");

beforeEach(async () => {
  ctx = await useFreshDb();
  const user = await upsertUser({ id: "job-alerts-user", name: "Sam", email: null, slackId: null });
  const server = await createServer(user.id, "job-alerts-server");
  const project = await createProject(user.id, {
    serverId: server.id,
    name: "Scheduled Alerts",
    port: 3011,
    repoUrl: "https://github.com/example/demo",
    runtime: "node",
    startCommand: "node server.js",
  });
  projectId = project.id;
  jobId = "job-alerts-job";
  await ctx.db.insert(schema.scheduledJobs).values({
    id: jobId,
    projectId,
    name: "Nightly backup",
    schedule: "0 2 * * *",
    command: "backup.sh",
    steps: "[]",
    timeZone: "UTC",
    enabled: true,
    createdAt: baseTime,
    updatedAt: baseTime,
  });
});

afterEach(async () => {
  await ctx.cleanup();
});

async function addRun(
  id: string,
  state: "running" | "cancelling" | "succeeded" | "failed" | "cancelled" | "unknown",
  updatedAt: Date,
  exitCode: number | null = state === "failed" ? 1 : 0,
  forJobId = jobId
) {
  await ctx.db.insert(schema.scheduledJobRuns).values({
    id,
    jobId: forJobId,
    invocationId: `invocation-${id}`,
    startedAt: new Date(updatedAt.getTime() - 10_000),
    endedAt: updatedAt,
    state,
    exitCode,
    exitStatus: state === "failed" ? "exit-code" : null,
    cancelRequestedAt: null,
    createdAt: updatedAt,
    updatedAt,
  });
}

async function jobAlerts() {
  return ctx.db.select().from(schema.alertEvents).where(eq(schema.alertEvents.projectId, projectId));
}

describe("scheduled job failure alerts", () => {
  it("posts a failed run to the project's own webhook", async () => {
    const url = "https://discord.com/api/webhooks/123456789012345678/abc_DEF-123";
    const { userId } = (await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get())!;
    await setNotifications(userId, projectId, { url, on: "all" });
    const cursor = createJobFailureAlertCursor(baseTime);
    await addRun("hooked", "failed", new Date(baseTime.getTime() + 1_000));
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    try {
      await evaluateJobFailureAlerts(new Date(baseTime.getTime() + 2_000), cursor);
      expect(spy.mock.calls.map(([target]) => target)).toEqual([url]);
    } finally {
      spy.mockRestore();
    }
  });

  it("creates one event per newly seen failed run and advances its cursor", async () => {
    const runTime = new Date(baseTime.getTime() + 1_000);
    const evaluatedAt = new Date(runTime.getTime() + 1_000);
    const cursor = createJobFailureAlertCursor();
    await addRun("failed-run-1", "failed", runTime, 17);

    await evaluateJobFailureAlerts(evaluatedAt, cursor);

    const [event] = await jobAlerts();
    expect(event).toMatchObject({
      id: "job-run:failed-run-1",
      projectId,
      type: "job",
      message: expect.stringContaining("Job ID=job-alerts-job; Run ID=failed-run-1"),
      resolvedAt: runTime,
    });
    expect(event.message).toContain("exit code 17");
    expect(cursor.after).toEqual(evaluatedAt);

    await evaluateJobFailureAlerts(new Date(evaluatedAt.getTime() + 1_000), cursor);
    expect(await jobAlerts()).toHaveLength(1);
  });

  it("suppresses another failure for the same job inside the one-hour cooldown", async () => {
    const firstAt = new Date(baseTime.getTime() + 1_000);
    const cursor = createJobFailureAlertCursor();
    await addRun("failed-run-1", "failed", firstAt);
    await evaluateJobFailureAlerts(firstAt, cursor);

    const repeatedAt = new Date(firstAt.getTime() + 30 * 60_000);
    await addRun("failed-run-2", "failed", repeatedAt);
    await evaluateJobFailureAlerts(repeatedAt, cursor);

    expect(await jobAlerts()).toHaveLength(1);
  });

  it("allows a new event after the same job's cooldown expires", async () => {
    const firstAt = new Date(baseTime.getTime() + 1_000);
    const cursor = createJobFailureAlertCursor();
    await addRun("failed-run-1", "failed", firstAt);
    await evaluateJobFailureAlerts(firstAt, cursor);

    const nextAt = new Date(firstAt.getTime() + 60 * 60_000 + 1);
    await addRun("failed-run-2", "failed", nextAt);
    await evaluateJobFailureAlerts(nextAt, cursor);

    expect(await jobAlerts()).toHaveLength(2);
  });

  it("keeps cooldowns independent for different jobs in the same project", async () => {
    const otherJobId = "job-alerts-job-2";
    await ctx.db.insert(schema.scheduledJobs).values({
      id: otherJobId,
      projectId,
      name: "Hourly cleanup",
      schedule: "0 * * * *",
      command: "cleanup.sh",
      steps: "[]",
      timeZone: "UTC",
      enabled: true,
      createdAt: baseTime,
      updatedAt: baseTime,
    });
    const firstAt = new Date(baseTime.getTime() + 1_000);
    const cursor = createJobFailureAlertCursor();
    await addRun("failed-run-1", "failed", firstAt);
    await evaluateJobFailureAlerts(firstAt, cursor);

    const otherAt = new Date(firstAt.getTime() + 30 * 60_000);
    await addRun("other-job-failed-run", "failed", otherAt, 1, otherJobId);
    await evaluateJobFailureAlerts(otherAt, cursor);

    expect(await jobAlerts()).toHaveLength(2);
  });

  it("does not alert for succeeded, cancelled, or unknown runs and still advances the cursor", async () => {
    const completedAt = new Date(baseTime.getTime() + 5_000);
    const evaluatedAt = new Date(completedAt.getTime() + 1_000);
    const cursor = createJobFailureAlertCursor();
    await addRun("succeeded-run", "succeeded", completedAt, 0);
    await addRun("cancelled-run", "cancelled", new Date(completedAt.getTime() + 1), 143);
    await addRun("unknown-run", "unknown", new Date(completedAt.getTime() + 2), null);

    await evaluateJobFailureAlerts(evaluatedAt, cursor);

    expect(await jobAlerts()).toHaveLength(0);
    expect(cursor.after).toEqual(evaluatedAt);
  });
});
