import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { apiUpdateDeploymentHealthCheck } from "@/server/api-v1-deployments";
import { upsertUser } from "@/server/auth/session";
import { newId } from "@/server/crypto";
import { currentProblems } from "@/server/current-problems";
import { schema } from "@/server/db";
import { currentProductionId } from "@/server/deploy/app-state";
import { serverDiscriminator, unitName } from "@/server/deploy/layout";
import { operateDeployment } from "@/server/deploy/lifecycle";
import { HEALTH_TICK_MS, runHealthPass, runMonitorPass } from "@/server/monitor";
import { createProject, updateProject } from "@/server/projects";
import { projectViews } from "@/server/queries";
import { createServer } from "@/server/servers";
import { publicStatus } from "@/server/status-page";
import { useFreshDb } from "@/server/test/db";
import { startMockSsh, type MockSsh } from "@/server/test/mock-ssh";

/** Stopping, starting and timed checks against a mock SSH server that only answers prepared text. */

const T0 = new Date("2026-06-01T10:00:00.000Z");
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
const DOWN = "EGG_LoadState=loaded\nEGG_ActiveState=failed\nEGG_SubState=failed\nEGG_HTTP=000 0.00\n";
const UP = "EGG_LoadState=loaded\nEGG_ActiveState=active\nEGG_SubState=running\nEGG_HTTP=200 0.01\n";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let mock: MockSsh;
let userId: string;
let projectId: string;
let deploymentId: string;
let unit: string;
let scripts: string[] = [];
let reading = UP;
/** Runs while the container answers a status check. */
let duringCheck: (() => Promise<void>) | null = null;
let stopFails = false;

const isCheck = (s: string) => s.includes("EGG_HTTP=");
const isStop = (s: string) => s.includes("systemctl stop ");
const project = async () => (await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get())!;
const set = (values: Partial<typeof schema.projects.$inferInsert>) => ctx.db.update(schema.projects).set(values).where(eq(schema.projects.id, projectId));
const downAlerts = () => ctx.db.select().from(schema.alertEvents).where(eq(schema.alertEvents.projectId, projectId));
const fail = (err: unknown) => { throw err; };

beforeAll(async () => {
  ctx = await useFreshDb();
  userId = (await upsertUser({ id: "stop-user", name: "Sam", email: null, slackId: null })).id;
  const server = await createServer(userId, "stop-server", { host: "127.0.0.1", port: 1 });
  mock = await startMockSsh({
    authorizedKeys: [server.publicKey],
    handler: async (_command, stdin) => {
      const script = stdin.toString();
      scripts.push(script);
      if (isCheck(script)) {
        await duringCheck?.();
        // The monitor asks for several apps in one script, each after its own marker.
        return { code: 0, stdout: script.includes("EGG_STATUS_0") ? `\nEGG_STATUS_0\n${reading}` : reading };
      }
      if (isStop(script) && stopFails) return { code: 1, stderr: "unit is busy" };
      return { code: 0, stdout: "uid=0\nhome=/root\n" };
    },
  });
  await ctx.db.update(schema.servers)
    .set({ port: mock.port, hostKeyFingerprint: mock.hostKeyFingerprint, status: "connected" })
    .where(eq(schema.servers.id, server.id));
  const created = await createProject(userId, {
    serverId: server.id, name: "Pause Me", repoUrl: "https://github.com/example/pause", runtime: "node", startCommand: "node server.js", port: 3055,
  });
  projectId = created.id;
  unit = unitName(created.slug, undefined, serverDiscriminator(server.id));
  deploymentId = newId();
  await ctx.db.insert(schema.deployments).values({
    id: deploymentId, projectId, env: "production", state: "ready", isCurrent: true, branch: "main",
    releaseId: "r1", port: 3055, source: "manual", createdAt: T0,
  } as typeof schema.deployments.$inferInsert);
});

afterAll(async () => {
  await mock.stop();
  await ctx.cleanup();
});

beforeEach(async () => {
  scripts = [];
  reading = UP;
  duringCheck = null;
  stopFails = false;
  await ctx.db.delete(schema.alertEvents);
  await ctx.db.delete(schema.usageSamples);
  await set({
    stoppedAt: null, monitorState: "up", monitorFailures: 0, monitorSince: null, alertFailures: 2, healthCheckedAt: null,
    healthIntervalSeconds: null, healthTimeoutSeconds: 3, healthDeployIntervalSeconds: 1, healthDeployWaitSeconds: 45, statusKey: null,
  });
});

describe("stopping an app on purpose", () => {
  it("stops the service for good, remembers it, and keeps every setting", async () => {
    const before = await project();
    await operateDeployment(userId, deploymentId, { action: "stop" });
    const script = scripts.find(isStop)!;
    expect(script).toContain(`systemctl stop '${unit}'`);
    expect(script).toContain(`systemctl disable '${unit}'`);
    const after = await project();
    expect(after.stoppedAt).toBeInstanceOf(Date);
    expect({ ...after, stoppedAt: null, updatedAt: before.updatedAt, monitorState: before.monitorState, monitorSince: before.monitorSince }).toEqual(before);
    expect(after).toMatchObject({ monitorState: "unknown", monitorSince: null });
    expect(await currentProductionId(projectId)).toBe(deploymentId);
  });

  it("is not checked and raises no alert while it is stopped", async () => {
    await operateDeployment(userId, deploymentId, { action: "stop" });
    await set({ healthIntervalSeconds: 60 });
    reading = DOWN;
    scripts = [];
    for (let i = 0; i < 3; i++) {
      await runMonitorPass(fail, at(i * 300));
      expect(await runHealthPass(fail, at(i * 300))).toBe(0);
    }
    expect(scripts.filter(isCheck)).toEqual([]);
    expect(await downAlerts()).toEqual([]);
    const [view] = await projectViews(userId);
    expect(view.monitor).toBe("unknown");
    expect(view.stoppedAt).not.toBeNull();
  }, 60_000);

  it("closes an open outage quietly when the app is stopped", async () => {
    await set({ monitorState: "down", monitorFailures: 2 });
    const open = newId();
    const deployAlert = newId();
    await ctx.db.insert(schema.alertEvents).values([
      { id: open, projectId, type: "down", message: "It stopped answering.", firedAt: T0, muted: false },
      { id: deployAlert, projectId, type: "deploy", message: "A deployment failed.", firedAt: T0, muted: false },
    ]);
    await operateDeployment(userId, deploymentId, { action: "stop" });
    const rows = await downAlerts();
    expect(rows.find((r) => r.id === open)?.resolvedAt).toBeInstanceOf(Date);
    expect(rows.find((r) => r.id === deployAlert)?.resolvedAt).toBeNull();

    // Nothing is announced as back up when it starts and answers.
    await operateDeployment(userId, deploymentId, { action: "start" });
    await runMonitorPass(fail, T0);
    expect((await project()).monitorState).toBe("up");
    expect(await downAlerts()).toHaveLength(2);
    expect(await ctx.db.select().from(schema.notificationDeliveries)).toEqual([]);
  });

  it("reports no outage when it is stopped while a check is already running", async () => {
    await set({ alertFailures: 1 });
    reading = DOWN;
    duringCheck = () => set({ stoppedAt: new Date() }).then(() => undefined);
    await runMonitorPass(fail, T0);
    expect(scripts.filter(isCheck)).toHaveLength(1);
    expect(await downAlerts()).toEqual([]);
    expect((await project()).monitorState).toBe("up");
  });

  it("starts again with monitoring back on", async () => {
    await operateDeployment(userId, deploymentId, { action: "stop" });
    await operateDeployment(userId, deploymentId, { action: "start" });
    expect(scripts.at(-1)).toContain(`systemctl enable '${unit}'`);
    expect(scripts.at(-1)).toContain(`systemctl restart '${unit}'`);
    expect((await project()).stoppedAt).toBeNull();

    reading = DOWN;
    await runMonitorPass(fail, T0);
    await runMonitorPass(fail, at(300));
    expect((await downAlerts()).filter((a) => a.type === "down")).toHaveLength(1);
  });

  it("stays marked as running when the container refuses to stop it", async () => {
    stopFails = true;
    await expect(operateDeployment(userId, deploymentId, { action: "stop" })).rejects.toMatchObject({ status: 502 });
    expect((await project()).stoppedAt).toBeNull();
  });

  it("is refused while a production deployment is running", async () => {
    const running = newId();
    await ctx.db.insert(schema.deployments).values({
      id: running, projectId, env: "production", state: "building", isCurrent: false, branch: "main",
      releaseId: "r2", port: 3055, source: "manual", createdAt: T0,
    } as typeof schema.deployments.$inferInsert);
    try {
      for (const action of ["stop", "start"] as const) {
        await expect(operateDeployment(userId, deploymentId, { action })).rejects.toMatchObject({ status: 409 });
      }
      expect(scripts).toEqual([]);
      expect((await project()).stoppedAt).toBeNull();
    } finally {
      await ctx.db.delete(schema.deployments).where(eq(schema.deployments.id, running));
    }
  });

  it("is shown as stopped on the status page and is not listed as a problem", async () => {
    await set({ stoppedAt: at(60), monitorState: "down", statusKey: "stopped-status-key", lastExitResult: "oom-kill" });
    const status = await publicStatus("stopped-status-key", at(120));
    expect(status).toMatchObject({ state: "unknown", stopped: true });
    expect(await currentProblems(userId, projectId)).toEqual([]);
    await set({ stoppedAt: null });
    expect((await currentProblems(userId, projectId)).length).toBeGreaterThan(0);
    await set({ lastExitResult: null });
  });
});

describe("health check settings", () => {
  it("checks an app with its own interval on that interval, and leaves it out of the regular pass", async () => {
    await set({ healthIntervalSeconds: 120, healthTimeoutSeconds: 9 });
    expect(await runHealthPass(fail, T0)).toBe(1);
    expect(scripts.find(isCheck)).toContain("--max-time 9 ");
    expect(await runHealthPass(fail, at(60))).toBe(0);
    // A timer that fires a little early still counts.
    expect(await runHealthPass(fail, new Date(at(120).getTime() - HEALTH_TICK_MS / 2))).toBe(1);
    expect(await ctx.db.select().from(schema.usageSamples)).toEqual([]);

    scripts = [];
    await runMonitorPass(fail, at(600));
    expect(scripts.filter(isCheck)).toEqual([]);
    expect(await ctx.db.select().from(schema.usageSamples)).toHaveLength(1);
  });

  it("leaves an app without an interval to the regular pass", async () => {
    expect(await runHealthPass(fail, T0)).toBe(0);
    await runMonitorPass(fail, T0);
    expect(scripts.filter(isCheck)).toHaveLength(1);
  });

  it("calls the app down after the chosen number of failed checks", async () => {
    await set({ healthIntervalSeconds: 60, alertFailures: 3 });
    reading = DOWN;
    const states: string[] = [];
    for (let i = 0; i < 3; i++) {
      await runHealthPass(fail, at(i * 60));
      states.push((await project()).monitorState);
    }
    expect(states).toEqual(["up", "up", "down"]);
  });

  it("refuses values outside the limits and a pause that is not shorter than the wait", async () => {
    for (const bad of [
      { healthTimeoutSeconds: 0 }, { healthTimeoutSeconds: 31 }, { healthIntervalSeconds: 59 }, { healthIntervalSeconds: 901 },
      { healthDeployIntervalSeconds: 1.5 }, { healthDeployWaitSeconds: 9 }, { healthDeployWaitSeconds: 601 }, { alertFailures: 11 },
    ]) {
      await expect(updateProject(userId, projectId, bad), JSON.stringify(bad)).rejects.toThrow();
    }
    await expect(updateProject(userId, projectId, { healthDeployIntervalSeconds: 20, healthDeployWaitSeconds: 20 })).rejects.toMatchObject({ status: 400 });
    expect((await project()).healthDeployWaitSeconds).toBe(45);
  });

  it("changes only what the API call sends", async () => {
    const principal = { userId, tokenId: "t", scopes: ["projects:write", "projects:read"] } as Parameters<typeof apiUpdateDeploymentHealthCheck>[0];
    const { project: shown } = await apiUpdateDeploymentHealthCheck(principal, projectId, { healthIntervalSeconds: 90, failuresBeforeDown: 4 });
    expect(shown).toMatchObject({ healthPath: "/", healthIntervalSeconds: 90, failuresBeforeDown: 4, healthTimeoutSeconds: 3, healthDeployWaitSeconds: 45, stoppedAt: null });
    expect(await project()).toMatchObject({ healthIntervalSeconds: 90, alertFailures: 4 });
    await apiUpdateDeploymentHealthCheck(principal, projectId, { healthIntervalSeconds: null });
    expect((await project()).healthIntervalSeconds).toBeNull();
    await expect(apiUpdateDeploymentHealthCheck(principal, projectId, {})).rejects.toMatchObject({ status: 400 });
  });
});
