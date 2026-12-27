import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { ZodError } from "zod";
import { upsertUser } from "@/server/auth/session";
import { zodToHttp } from "@/server/http";
import { schema } from "@/server/db";
import {
  checkProjectAlertRules,
  evaluateAlertRule,
  isHealthy,
  isSlow,
  nextMonitorState,
  planResourceAlerts,
  readResources,
  ruleMetricValue,
  type Reading,
  type ResourceKind,
  type RuleEvaluationState,
} from "@/server/monitor";
import {
  alertOverview,
  alertSettingsInput,
  alertSettingsView,
  announceRuleAlert,
  clearNotifications,
  clearMute,
  createAlertRule,
  createNotificationDestination,
  deleteAlertRule,
  deleteNotificationDestination,
  type Fetcher,
  getAlerts,
  isMuted,
  listAlertRules,
  listNotificationDestinations,
  listProjectNotificationDestinations,
  MAX_ALERT_RULES_PER_PROJECT,
  MAX_ROUTES_PER_PROJECT,
  muteFields,
  notifyDeploymentFinished,
  notifyDeployRegressed,
  notifyDestinations,
  openAlert,
  pruneAlertEvents,
  pruneNotificationDeliveries,
  replayDestinationEvents,
  removeProjectNotificationDestination,
  resolveAlert,
  sendTestDestination,
  setAlertSettings,
  setMute,
  setNotifications,
  setProjectNotificationDestination,
  updateAlertRule,
  updateNotificationDestination,
} from "@/server/notify";
import { createProject, deployBranch, type ProjectRow } from "@/server/projects";
import { createServer } from "@/server/servers";
import { parseServiceStatus } from "@/server/service-status";
import { useFreshDb } from "@/server/test/db";
import { WebhookSendError, type Transport } from "@/server/webhook-net";

/**
 * The status and code the API answers a refused call with. The service layer throws a ZodError
 * from its parse; the route wrapper maps it with zodToHttp to a 400 "validation". Anything else
 * (a TypeError from a bug, say) fails the mapping, so it fails the test rather than passing.
 */
async function refusalOf(attempt: Promise<unknown>) {
  return attempt.then(
    () => {
      throw new Error("The call was accepted, but it should have been refused.");
    },
    (err: unknown) => zodToHttp(err as ZodError)
  );
}

const LIMITS ={ diskPct: 90, memoryPct: 90, cpuPct: 90 };
const usage = (over: Partial<Record<string, number | null>> = {}) => ({
  cpuLoad: 0.2,
  cpus: 4,
  memUsedMb: 400,
  memTotalMb: 1000,
  diskUsedMb: 5000,
  diskTotalMb: 10000,
  ...over,
});

const status = (lines: string[]) => parseServiceStatus(lines.join("\n"));
const running = ["EGG_LoadState=loaded", "EGG_ActiveState=active", "EGG_SubState=running"];

describe("readResources", () => {
  it("reports each resource as a whole percent against its own limit", () => {
    const r = readResources(usage({ diskUsedMb: 9100 }), LIMITS);
    expect(r).toEqual([
      { kind: "disk", percent: 91, limit: 90, over: true },
      { kind: "memory", percent: 40, limit: 90, over: false },
      { kind: "cpu", percent: 5, limit: 90, over: false },
    ]);
  });

  it("treats the limit itself as a crossing but 89.9 as below it", () => {
    expect(readResources(usage({ diskUsedMb: 9000 }), LIMITS)[0]).toMatchObject({ percent: 90, over: true });
    expect(readResources(usage({ diskUsedMb: 8999 }), LIMITS)[0]).toMatchObject({ percent: 89, over: false });
  });

  it("uses load per core for CPU, so a busy 2 core box crosses at 1.8", () => {
    const busy = readResources(usage({ cpuLoad: 1.9, cpus: 2 }), LIMITS).find((x) => x.kind === "cpu");
    expect(busy).toMatchObject({ percent: 95, over: true });
    const calm = readResources(usage({ cpuLoad: 1.7, cpus: 2 }), LIMITS).find((x) => x.kind === "cpu");
    expect(calm?.over).toBe(false);
  });

  it("honours custom limits", () => {
    const r = readResources(usage({ memUsedMb: 600 }), { ...LIMITS, memoryPct: 60 });
    expect(r.find((x) => x.kind === "memory")?.over).toBe(true);
  });

  it("leaves out anything the probe could not read", () => {
    const r = readResources(
      usage({ diskUsedMb: null, memTotalMb: 0, cpuLoad: null }),
      LIMITS
    );
    expect(r).toEqual([]);
  });
});

describe("planResourceAlerts", () => {
  const over = (kind: ResourceKind, over = true): Reading => ({ kind, percent: over ? 95 : 50, limit: 90, over });

  it("fires on the first check over the limit", () => {
    const plan = planResourceAlerts([over("disk")], new Set());
    expect(plan.fire.map((r) => r.kind)).toEqual(["disk"]);
    expect(plan.resolve).toEqual([]);
  });

  it("stays quiet while the value stays over the limit", () => {
    const plan = planResourceAlerts([over("disk")], new Set<ResourceKind>(["disk"]));
    expect(plan).toEqual({ fire: [], resolve: [] });
  });

  it("announces once when it drops back below", () => {
    const plan = planResourceAlerts([over("disk", false)], new Set<ResourceKind>(["disk"]));
    expect(plan.resolve.map((r) => r.kind)).toEqual(["disk"]);
    expect(plan.fire).toEqual([]);
  });

  it("says nothing for a healthy value with no open alert", () => {
    expect(planResourceAlerts([over("cpu", false)], new Set())).toEqual({ fire: [], resolve: [] });
  });

  it("does not resolve a resource that has no reading this time", () => {
    expect(planResourceAlerts([], new Set<ResourceKind>(["memory"]))).toEqual({ fire: [], resolve: [] });
  });

  it("handles resources independently", () => {
    const plan = planResourceAlerts(
      [over("disk"), over("memory", false), over("cpu")],
      new Set<ResourceKind>(["memory", "cpu"])
    );
    expect(plan.fire.map((r) => r.kind)).toEqual(["disk"]);
    expect(plan.resolve.map((r) => r.kind)).toEqual(["memory"]);
  });

});

describe("the down rule", () => {
  it("keeps two failed checks as the default", () => {
    const first = nextMonitorState({ state: "up", failures: 0 }, false);
    expect(first.change).toBeNull();
    expect(nextMonitorState(first, false).change).toBe("down");
  });

  it("can go down on the first failed check", () => {
    expect(nextMonitorState({ state: "up", failures: 0 }, false, 1).change).toBe("down");
  });

  it("waits for as many failures as asked, then fires once", () => {
    let s: { state: "up" | "down" | "unknown"; failures: number } = { state: "up", failures: 0 };
    const changes: (string | null)[] = [];
    for (let i = 0; i < 7; i++) {
      const t = nextMonitorState(s, false, 5);
      changes.push(t.change);
      s = t;
    }
    expect(changes).toEqual([null, null, null, null, "down", null, null]);
  });

  it("recovers with one good check whatever the limit", () => {
    expect(nextMonitorState({ state: "down", failures: 9 }, true, 10).change).toBe("up");
  });

  it("counts an answer slower than the limit as a failed check", () => {
    const slow = status([...running, "EGG_HTTP=200 1.20"]);
    expect(isSlow(slow, 1000)).toBe(true);
    expect(isHealthy(slow, 1000)).toBe(false);
    expect(isHealthy(slow, 2000)).toBe(true);
    expect(isHealthy(slow, null)).toBe(true);
    expect(isHealthy(slow)).toBe(true);
  });

  it("ignores the limit when there is no timing", () => {
    expect(isHealthy(status(running), 100)).toBe(true);
    expect(isSlow(status([...running, "EGG_HTTP=000 0.00"]), 100)).toBe(false);
  });
});

describe("mute windows", () => {
  const now = new Date("2026-03-01T12:00:00Z");

  it("is not muted by default", () => {
    expect(isMuted({ alertMutedUntil: null, alertMutedForever: false }, now)).toBe(false);
  });

  it("mutes for 1 hour, then stops exactly at the end", () => {
    const f = muteFields("1h", now);
    expect(f.alertMutedUntil?.toISOString()).toBe("2026-03-01T13:00:00.000Z");
    expect(isMuted(f, new Date("2026-03-01T12:59:59Z"))).toBe(true);
    expect(isMuted(f, new Date("2026-03-01T13:00:00Z"))).toBe(false);
  });

  it("mutes until resumed with no end", () => {
    const f = muteFields("until_resumed", now);
    expect(f).toEqual({ alertMutedUntil: null, alertMutedForever: true });
    expect(isMuted(f, new Date("2030-01-01T00:00:00Z"))).toBe(true);
  });
});

describe("validation", () => {
  const bad = (v: unknown) => alertSettingsInput.safeParse(v).success;

  it("accepts whole percentages from 1 to 100", () => {
    expect(bad({ diskPct: 1, memoryPct: 75, cpuPct: 100 })).toBe(true);
    expect(bad({})).toBe(true);
  });

  it("rejects values above 100", () => {
    for (const k of ["diskPct", "memoryPct", "cpuPct"]) expect(bad({ [k]: 101 })).toBe(false);
  });

  it("rejects negatives and zero", () => {
    for (const k of ["diskPct", "memoryPct", "cpuPct"]) {
      expect(bad({ [k]: -1 })).toBe(false);
      expect(bad({ [k]: 0 })).toBe(false);
    }
  });

  it("rejects fractions, strings and non-numbers", () => {
    for (const v of [89.5, "90", Number.NaN, Infinity, null, true]) {
      expect(bad({ diskPct: v }), String(v)).toBe(false);
    }
  });

  it("limits failed checks to 1 through 10", () => {
    expect(bad({ failuresBeforeDown: 1 })).toBe(true);
    expect(bad({ failuresBeforeDown: 10 })).toBe(true);
    expect(bad({ failuresBeforeDown: 0 })).toBe(false);
    expect(bad({ failuresBeforeDown: 11 })).toBe(false);
    expect(bad({ failuresBeforeDown: 2.5 })).toBe(false);
  });

  it("allows null to switch the response time limit off", () => {
    expect(bad({ slowMs: null })).toBe(true);
    expect(bad({ slowMs: 1500 })).toBe(true);
    expect(bad({ slowMs: 10 })).toBe(false);
    expect(bad({ slowMs: 1500.5 })).toBe(false);
    expect(bad({ slowMs: -5 })).toBe(false);
    expect(bad({ slowMs: 100_000 })).toBe(false);
  });

  it("checks the channels are booleans", () => {
    expect(bad({ channels: { down: false } })).toBe(true);
    expect(bad({ channels: { down: "no" } })).toBe(false);
  });

});

// ------------------------------------------------------------ stored behaviour

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
let otherUserId: string;
let project: ProjectRow;

const DISCORD = "https://discord.com/api/webhooks/123456789012345678/abc_DEF-123";
const okFetch: Fetcher = () => Promise.resolve(new Response(null, { status: 204 }));
const NOW = new Date("2026-03-01T12:00:00Z");

beforeAll(async () => {
  ctx = await useFreshDb();
  userId = (await upsertUser({ id: "a1", name: "Sam", email: null, slackId: null })).id;
  otherUserId = (await upsertUser({ id: "a2", name: "Alex", email: null, slackId: null })).id;
  const serverId = (await createServer(userId, "sam-r")).id;
  project = await createProject(userId, {
    serverId,
    name: "Alerted",
    port: 3011,
    repoUrl: "https://github.com/example/demo",
    runtime: "node",
    startCommand: "node server.js",
  });
  await setNotifications(userId, project.id, { url: DISCORD, on: "all" });
});
afterAll(async () => {
  await ctx.cleanup();
});

const row = async () =>
  (await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, project.id)).get())!;
const events = () => ctx.db.select().from(schema.alertEvents).where(eq(schema.alertEvents.projectId, project.id));
const reset = async () => {
  await ctx.db.delete(schema.alertEvents).where(eq(schema.alertEvents.projectId, project.id));
  await ctx.db
    .update(schema.projects)
    .set({
      workloadKind: "web",
      alertMutedUntil: null,
      alertMutedForever: false,
      alertOnDown: true,
      alertOnRecovery: true,
      alertOnResource: true,
      alertOnDeploy: true,
    })
    .where(eq(schema.projects.id, project.id));
};

describe("defaults", () => {
  it("match the old behaviour", async () => {
    const s = alertSettingsView(await row());
    expect(s).toEqual({
      diskPct: 90,
      memoryPct: 90,
      cpuPct: 90,
      failuresBeforeDown: 2,
      slowMs: null,
      channels: { down: true, recovery: true, resource: true, deploy: true },
      mute: { active: false, forever: false, until: null },
    });
  });
});

describe("firing and sending", () => {
  it("sends one message when it goes down and one when it recovers", async () => {
    await reset();
    const fetcher = vi.fn(okFetch);
    await openAlert(await row(), "down", "The service is failed.", NOW, fetcher);
    await resolveAlert(await row(), "down", "It is answering again.", new Date(NOW.getTime() + 60_000), fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [e] = await events();
    expect(e).toMatchObject({ type: "down", muted: false });
    expect(e.resolvedAt?.getTime()).toBe(NOW.getTime() + 60_000);
  });

  it("announces recovery only once when two checks close the same alert", async () => {
    await reset();
    const fetcher = vi.fn(okFetch);
    const current = await row();
    const recoveredAt = new Date(NOW.getTime() + 60_000);
    await openAlert(current, "down", "The service is failed.", NOW, fetcher);

    await Promise.all([
      resolveAlert(current, "down", "It is answering again.", recoveredAt, fetcher),
      resolveAlert(current, "down", "It is answering again.", recoveredAt, fetcher),
    ]);

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await events()).toMatchObject([{ resolvedAt: recoveredAt }]);
  });

  it("sends resource warnings and the all-clear", async () => {
    await reset();
    const fetcher = vi.fn(okFetch);
    await openAlert(await row(), "disk", "Disk on the server reached 93% (your limit is 90%).", NOW, fetcher);
    await resolveAlert(await row(), "disk", "Disk on the server is back below 90% (now 70%).", NOW, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("respects the channel choices", async () => {
    await reset();
    await setAlertSettings(userId, project.id, { channels: { down: false, recovery: false, resource: false } });
    const fetcher = vi.fn(okFetch);
    await openAlert(await row(), "down", "x", NOW, fetcher);
    await resolveAlert(await row(), "down", "y", NOW, fetcher);
    await openAlert(await row(), "memory", "z", NOW, fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    // Still in the history, so people can see what happened.
    expect((await events()).map((e) => e.type).sort()).toEqual(["down", "memory"]);
  });

  it("can send recoveries but not outages", async () => {
    await reset();
    await setAlertSettings(userId, project.id, { channels: { down: false, recovery: true } });
    const fetcher = vi.fn(okFetch);
    await openAlert(await row(), "down", "x", NOW, fetcher);
    await resolveAlert(await row(), "down", "y", NOW, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("never throws when the webhook is broken", async () => {
    await reset();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing = vi.fn(() => Promise.reject(new Error("network down")));
    await expect(openAlert(await row(), "cpu", "x", NOW, failing)).resolves.toBeUndefined();
    warn.mockRestore();
    expect(await events()).toHaveLength(1);
  });

});

describe("muting", () => {
  it("records events but sends nothing while muted", async () => {
    await reset();
    await setMute(userId, project.id, { duration: "1h" }, NOW);
    const fetcher = vi.fn(okFetch);
    await openAlert(await row(), "down", "x", new Date(NOW.getTime() + 60_000), fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    const [e] = await events();
    expect(e.muted).toBe(true);
  });

  it("does not announce a recovery for an outage the webhook never heard about", async () => {
    // Muted when it fired, then resumed before the outage ended.
    await reset();
    await setMute(userId, project.id, { duration: "24h" }, new Date());
    const fetcher = vi.fn(okFetch);
    await openAlert(await row(), "down", "x", new Date(), fetcher);
    await clearMute(userId, project.id);
    await resolveAlert(await row(), "down", "y", new Date(), fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    const [e] = await events();
    expect(e.resolvedAt).not.toBeNull();
  });

  it("sends again once the window has passed", async () => {
    await reset();
    await setMute(userId, project.id, { duration: "1h" }, NOW);
    const fetcher = vi.fn(okFetch);
    await openAlert(await row(), "disk", "x", new Date(NOW.getTime() + 61 * 60_000), fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("resumes on request and reports the state", async () => {
    await reset();
    const muted = await setMute(userId, project.id, { duration: "until_resumed" });
    expect(muted.mute).toMatchObject({ active: true, forever: true, until: null });
    expect((await alertOverview(userId)).muted.map((m) => m.slug)).toEqual([project.slug]);
    const timed = await setMute(userId, project.id, { duration: "1h" });
    expect(timed.mute).toMatchObject({ active: true, forever: false });
    expect(timed.mute.until).not.toBeNull();
    const resumed = await clearMute(userId, project.id);
    expect(resumed.mute).toEqual({ active: false, forever: false, until: null });
    expect((await alertOverview(userId)).muted).toEqual([]);
  });

  it("rejects an unknown duration", async () => {
    await expect(refusalOf(setMute(userId, project.id, { duration: "1w" }))).resolves.toMatchObject({
      status: 400,
      code: "validation",
      message: expect.stringMatching(/^duration: /),
    });
  });
});

describe("deploy results", () => {
  async function finished(state: "ready" | "error") {
    const dep = await deployBranch(userId, project.id);
    await ctx.db
      .update(schema.deployments)
      .set({ state, startedAt: new Date(Date.now() - 5000), finishedAt: new Date(), error: state === "error" ? "boom" : null })
      .where(eq(schema.deployments.id, dep.id));
    return dep.id;
  }

  it("keeps the stored choice when a new address comes without one", async () => {
    await setNotifications(userId, project.id, { url: DISCORD, on: "failures" });
    await setNotifications(userId, project.id, { url: DISCORD });
    expect((await row()).notifyOn).toBe("failures");
    await setNotifications(userId, project.id, { url: DISCORD, on: "all" });
  });

  it("keeps the all and failures behaviour and records what was sent", async () => {
    await reset();
    await setNotifications(userId, project.id, { url: DISCORD, on: "failures" });
    const good = await finished("ready");
    const bad = await finished("error");
    const fetcher = vi.fn(okFetch);
    await notifyDeploymentFinished(good, fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    await notifyDeploymentFinished(bad, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    // The history keeps both; "failures" only narrows what the webhook is sent.
    const ev = await events();
    expect(ev).toHaveLength(2);
    expect(ev[0]).toMatchObject({ type: "deploy", muted: false });
    await setNotifications(userId, project.id, { url: DISCORD, on: "all" });
  });

  it("is switched off by its channel", async () => {
    await reset();
    await setAlertSettings(userId, project.id, { channels: { deploy: false } });
    const fetcher = vi.fn(okFetch);
    await notifyDeploymentFinished(await finished("error"), fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await events()).toHaveLength(0);
  });

  it("is recorded but not sent while muted", async () => {
    await reset();
    await setMute(userId, project.id, { duration: "1h" });
    const fetcher = vi.fn(okFetch);
    await notifyDeploymentFinished(await finished("ready"), fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await events())[0]).toMatchObject({ type: "deploy", muted: true });
  });
});

describe("settings", () => {
  it("saves only the fields that were sent", async () => {
    await reset();
    await setAlertSettings(userId, project.id, { diskPct: 80, slowMs: 1500 });
    const s = await setAlertSettings(userId, project.id, { failuresBeforeDown: 4 });
    expect(s).toMatchObject({ diskPct: 80, memoryPct: 90, failuresBeforeDown: 4, slowMs: 1500 });
    const off = await setAlertSettings(userId, project.id, { slowMs: null });
    expect(off.slowMs).toBeNull();
    await setAlertSettings(userId, project.id, { diskPct: 90, failuresBeforeDown: 2 });
  });

  it("refuses bad values with a 400 and changes nothing", async () => {
    await expect(refusalOf(setAlertSettings(userId, project.id, { diskPct: 101 }))).resolves.toMatchObject({
      status: 400,
      code: "validation",
      message: "diskPct: The disk limit cannot be above 100.",
    });
    await expect(refusalOf(setAlertSettings(userId, project.id, { memoryPct: -3 }))).resolves.toMatchObject({
      status: 400,
      code: "validation",
      message: "memoryPct: The memory limit must be at least 1.",
    });
    await expect(refusalOf(setAlertSettings(userId, project.id, { cpuPct: 50.5 }))).resolves.toMatchObject({
      status: 400,
      code: "validation",
      message: "cpuPct: The CPU limit must be a whole number.",
    });
    expect((await row()).alertDiskPct).toBe(90);
  });

  it("belongs to the owner", async () => {
    await expect(setAlertSettings(otherUserId, project.id, { diskPct: 80 })).rejects.toMatchObject({ status: 404 });
    await expect(setMute(otherUserId, project.id, { duration: "1h" })).rejects.toMatchObject({ status: 404 });
    await expect(getAlerts(otherUserId, project.id)).rejects.toMatchObject({ status: 404 });
  });

  it("feeds the lowest limits to the projects page", async () => {
    await setAlertSettings(userId, project.id, { diskPct: 70 });
    expect((await alertOverview(userId)).limits).toEqual({ diskPct: 70, memoryPct: 90, cpuPct: 90 });
    expect((await alertOverview(otherUserId)).limits).toEqual({ diskPct: 90, memoryPct: 90, cpuPct: 90 });
    await setAlertSettings(userId, project.id, { diskPct: 90 });
  });
});

describe("history", () => {
  it("lists newest first with ISO times", async () => {
    await reset();
    await openAlert(await row(), "cpu", "older", new Date("2026-03-01T10:00:00Z"), okFetch);
    await openAlert(await row(), "memory", "newer", new Date("2026-03-01T11:00:00Z"), okFetch);
    const { history } = await getAlerts(userId, project.id);
    expect(history.map((h) => h.message)).toEqual(["newer", "older"]);
    expect(history[0]).toMatchObject({ resolvedAt: null, firedAt: "2026-03-01T11:00:00.000Z" });
  });

  it("keeps 90 days, and keeps alerts that are still open", async () => {
    await reset();
    const now = new Date("2026-06-01T00:00:00Z");
    const day = 86_400_000;
    const add = (id: string, type: "down" | "deploy" | "disk", firedDays: number, resolvedDays: number | null) =>
      ctx.db.insert(schema.alertEvents).values({
        id,
        projectId: project.id,
        type,
        message: id,
        firedAt: new Date(now.getTime() - firedDays * day),
        resolvedAt: resolvedDays === null ? null : new Date(now.getTime() - resolvedDays * day),
        muted: false,
      });
    await add("old-resolved", "down", 120, 119);
    await add("recent-resolved", "down", 100, 89);
    await add("old-deploy", "deploy", 91, null);
    await add("new-deploy", "deploy", 89, null);
    await add("still-open", "disk", 200, null);
    await pruneAlertEvents(now);
    expect((await events()).map((e) => e.id).sort()).toEqual(["new-deploy", "recent-resolved", "still-open"]);
  });
});

// --------------------------------------------------------- custom alert rules

describe("evaluateAlertRule", () => {
  const t0 = new Date("2026-03-01T12:00:00Z");
  const at = (ms: number) => new Date(t0.getTime() + ms);
  const MINUTE = 60_000;
  const blank: RuleEvaluationState = { breachStartedAt: null, recoveredAt: null, firedAt: null };
  const fired = (firedAt: Date): RuleEvaluationState => ({ breachStartedAt: null, recoveredAt: null, firedAt });

  it("waits for the hold to elapse before firing", () => {
    const first = evaluateAlertRule(blank, true, at(0), 3 * MINUTE, 0);
    expect(first).toEqual({ state: { breachStartedAt: at(0), recoveredAt: null, firedAt: null }, action: "none" });
    expect(evaluateAlertRule(first.state, true, at(2 * MINUTE), 3 * MINUTE, 0).action).toBe("none");
    const third = evaluateAlertRule(first.state, true, at(3 * MINUTE), 3 * MINUTE, 0);
    expect(third.action).toBe("fire");
    expect(third.state).toEqual({ breachStartedAt: null, recoveredAt: null, firedAt: at(3 * MINUTE) });
  });

  it("fires at once when there is no hold", () => {
    expect(evaluateAlertRule(blank, true, at(0), 0, 0).action).toBe("fire");
  });

  it("starts the hold over when the metric dips below", () => {
    const first = evaluateAlertRule(blank, true, at(0), 3 * MINUTE, 0);
    const dipped = evaluateAlertRule(first.state, false, at(2 * MINUTE), 3 * MINUTE, 0);
    expect(dipped).toEqual({ state: blank, action: "none" });
    const again = evaluateAlertRule(dipped.state, true, at(3 * MINUTE), 3 * MINUTE, 0);
    expect(again.state.breachStartedAt).toEqual(at(3 * MINUTE));
    expect(again.action).toBe("none");
  });

  it("stays quiet on repeat breaches while firing", () => {
    const decision = evaluateAlertRule(fired(at(0)), true, at(5 * MINUTE), 0, 0);
    expect(decision.action).toBe("none");
    expect(decision.state.firedAt).toEqual(at(0));
  });

  it("waits for the recovery duration, then resolves and clears the state", () => {
    const seen = evaluateAlertRule(fired(at(0)), false, at(MINUTE), 0, 3 * MINUTE);
    expect(seen.action).toBe("none");
    expect(seen.state.recoveredAt).toEqual(at(MINUTE));
    // Coming back over clears the recovery clock but keeps the rule firing.
    const backOver = evaluateAlertRule(seen.state, true, at(2 * MINUTE), 0, 3 * MINUTE);
    expect(backOver.state.recoveredAt).toBeNull();
    expect(backOver.state.firedAt).toEqual(at(0));
    const resolved = evaluateAlertRule(seen.state, false, at(4 * MINUTE), 0, 3 * MINUTE);
    expect(resolved.action).toBe("resolve");
    expect(resolved.state).toEqual(blank);
  });

  it("resolves at once when there is no recovery hold", () => {
    expect(evaluateAlertRule(fired(at(0)), false, at(MINUTE), 0, 0).action).toBe("resolve");
  });

  it("does nothing when there is no reading", () => {
    const prev: RuleEvaluationState = { breachStartedAt: at(0), recoveredAt: null, firedAt: null };
    const decision = evaluateAlertRule(prev, null, at(9 * MINUTE), MINUTE, MINUTE);
    expect(decision.action).toBe("none");
    expect(decision.state).toBe(prev);
  });
});

describe("ruleMetricValue", () => {
  it("reads the same shares the built-in alerts use", () => {
    expect(ruleMetricValue("memory", usage(), null)).toBe(40);
    expect(ruleMetricValue("disk", usage({ diskUsedMb: 9100 }), null)).toBe(91);
    expect(ruleMetricValue("cpu", usage({ cpuLoad: 1.9, cpus: 2 }), null)).toBe(95);
  });

  it("takes the response time from the health probe", () => {
    expect(ruleMetricValue("response_ms", usage(), status([...running, "EGG_HTTP=200 1.20"]))).toBe(1200);
  });

  it("is null when the probe could not read the figure", () => {
    expect(ruleMetricValue("memory", usage({ memTotalMb: 0 }), null)).toBeNull();
    expect(ruleMetricValue("cpu", usage({ cpuLoad: null }), null)).toBeNull();
    expect(ruleMetricValue("response_ms", usage(), status(running))).toBeNull();
  });
});

describe("alert rule CRUD", () => {
  const clean = async () => {
    await ctx.db.delete(schema.alertRules).where(eq(schema.alertRules.projectId, project.id));
  };

  it("creates, lists and deletes a rule, and records both in the audit log", async () => {
    await clean();
    const rule = await createAlertRule(userId, project.id, { name: "CPU hot", metric: "cpu", threshold: 80 });
    expect(rule).toMatchObject({
      name: "CPU hot",
      metric: "cpu",
      threshold: 80,
      holdSeconds: 0,
      resolveSeconds: 0,
      enabled: true,
      firing: false,
    });
    const audits = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "alert_rule.create"));
    expect(audits.at(-1)).toMatchObject({ userId, target: project.id });
    expect((await listAlertRules(userId, project.id)).map((r) => r.id)).toEqual([rule.id]);
    await deleteAlertRule(userId, project.id, rule.id);
    await clean();
    const gone = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "alert_rule.delete"));
    expect(gone.at(-1)).toMatchObject({ userId });
  });

  it("checks the threshold against the metric", async () => {
    await clean();
    await expect(createAlertRule(userId, project.id, { name: "x", metric: "cpu", threshold: 101 })).rejects.toMatchObject({ status: 400 });
    await expect(createAlertRule(userId, project.id, { name: "x", metric: "memory", threshold: 0 })).rejects.toMatchObject({ status: 400 });
    await expect(
      createAlertRule(userId, project.id, { name: "x", metric: "response_ms", threshold: 10 })
    ).rejects.toMatchObject({ status: 400, code: "validation", message: "A response time threshold must be 50 to 60000 ms." });
    await expect(createAlertRule(userId, project.id, { name: "x", metric: "response_ms", threshold: 60_001 })).rejects.toMatchObject({ status: 400 });
    // Fractions and empty names are refused by the input schema itself.
    await expect(refusalOf(createAlertRule(userId, project.id, { name: "x", metric: "cpu", threshold: 50.5 }))).resolves.toMatchObject({
      status: 400,
      message: "threshold: The threshold must be a whole number.",
    });
    await expect(refusalOf(createAlertRule(userId, project.id, { name: " ", metric: "cpu", threshold: 50 }))).resolves.toMatchObject({ status: 400 });
  });

  it("updates only the fields that were sent", async () => {
    await clean();
    const rule = await createAlertRule(userId, project.id, { name: "Mem", metric: "memory", threshold: 50, holdSeconds: 60 });
    const changed = await updateAlertRule(userId, project.id, rule.id, { threshold: 90 });
    expect(changed).toMatchObject({ name: "Mem", metric: "memory", threshold: 90, holdSeconds: 60 });
    const off = await updateAlertRule(userId, project.id, rule.id, { enabled: false });
    expect(off.enabled).toBe(false);
    await expect(refusalOf(updateAlertRule(userId, project.id, rule.id, {}))).resolves.toMatchObject({
      status: 400,
      message: expect.stringMatching(/Send at least one field/),
    });
    await clean();
  });

  it("belongs to the owner", async () => {
    await clean();
    const rule = await createAlertRule(userId, project.id, { name: "Mine", metric: "cpu", threshold: 50 });
    await expect(createAlertRule(otherUserId, project.id, { name: "x", metric: "cpu", threshold: 50 })).rejects.toMatchObject({ status: 404 });
    await expect(listAlertRules(otherUserId, project.id)).rejects.toMatchObject({ status: 404 });
    await expect(updateAlertRule(otherUserId, project.id, rule.id, { threshold: 60 })).rejects.toMatchObject({ status: 404 });
    await expect(updateAlertRule(userId, project.id, "nope", { threshold: 60 })).rejects.toMatchObject({ status: 404 });
    await expect(deleteAlertRule(otherUserId, project.id, rule.id)).rejects.toMatchObject({ status: 404 });
    await expect(deleteAlertRule(userId, project.id, "nope")).rejects.toMatchObject({ status: 404 });
    await clean();
  });

  it("caps the rules per project", async () => {
    await clean();
    for (let i = 0; i < MAX_ALERT_RULES_PER_PROJECT; i++) {
      await ctx.db.insert(schema.alertRules).values({
        id: `cap${i}`,
        projectId: project.id,
        name: `R${i}`,
        metric: "cpu",
        comparison: "above",
        threshold: 50,
        durationMinutes: 0,
        holdSeconds: 0,
        resolveSeconds: 0,
        enabled: false,
        createdAt: NOW,
        updatedAt: NOW,
      });
    }
    await expect(createAlertRule(userId, project.id, { name: "one more", metric: "cpu", threshold: 50 })).rejects.toMatchObject({ status: 409 });
    await clean();
  });
});

describe("checkProjectAlertRules", () => {
  const clean = async () => {
    await ctx.db.delete(schema.alertRules).where(eq(schema.alertRules.projectId, project.id));
    await ctx.db.delete(schema.notificationDestinations).where(eq(schema.notificationDestinations.userId, userId));
    await reset();
  };
  const ruleRows = () => ctx.db.select().from(schema.alertRules).where(eq(schema.alertRules.projectId, project.id));
  const MINUTE = 60_000;
  const routeAlerts = async () => {
    const dest = await createNotificationDestination(userId, { name: "Rule alerts", kind: "discord", url: DISCORD });
    await setProjectNotificationDestination(userId, project.id, dest.id, { events: ["alerts"] });
  };

  it("fires after the hold, stays quiet on repeats, and resolves after recovery", async () => {
    await clean();
    await routeAlerts();
    const fetcher = vi.fn(okFetch);
    await createAlertRule(userId, project.id, { name: "Mem high", metric: "memory", threshold: 50, holdSeconds: 300, resolveSeconds: 120 });
    const t1 = NOW;
    // 40% memory: under. Nothing happens.
    await checkProjectAlertRules(await row(), usage(), null, t1, fetcher);
    expect((await ruleRows())[0]).toMatchObject({ breachStartedAt: null, firedAt: null });
    // 60%: the breach clock starts.
    const over = usage({ memUsedMb: 600 });
    await checkProjectAlertRules(await row(), over, null, new Date(t1.getTime() + MINUTE), fetcher);
    expect((await ruleRows())[0]).toMatchObject({ breachStartedAt: new Date(t1.getTime() + MINUTE), firedAt: null });
    // Still inside the hold.
    await checkProjectAlertRules(await row(), over, null, new Date(t1.getTime() + 4 * MINUTE), fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await ruleRows())[0].firedAt).toBeNull();
    // Hold elapsed: it fires once and writes the audit entry.
    const t3 = new Date(t1.getTime() + 6 * MINUTE);
    await checkProjectAlertRules(await row(), over, null, t3, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await ruleRows())[0]).toMatchObject({ firedAt: t3, breachStartedAt: null });
    expect((await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "alert_rule.fire"))).at(-1)).toMatchObject({
      userId,
      target: project.id,
    });
    // Another over-threshold check stays quiet.
    await checkProjectAlertRules(await row(), over, null, new Date(t3.getTime() + MINUTE), fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    // Back under: the recovery clock starts, but the rule is still firing.
    const t5 = new Date(t3.getTime() + 2 * MINUTE);
    await checkProjectAlertRules(await row(), usage(), null, t5, fetcher);
    expect((await ruleRows())[0]).toMatchObject({ recoveredAt: t5, firedAt: t3 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    // Recovery hold elapsed: it resolves and announces once more.
    await checkProjectAlertRules(await row(), usage(), null, new Date(t5.getTime() + 2 * MINUTE), fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect((await ruleRows())[0]).toMatchObject({ firedAt: null, recoveredAt: null, breachStartedAt: null });
    expect((await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "alert_rule.resolve"))).at(-1)).toMatchObject({ userId });
  });

  it("records a muted fire and stays quiet on its recovery too", async () => {
    await clean();
    await setMute(userId, project.id, { duration: "24h" }, NOW);
    const fetcher = vi.fn(okFetch);
    await createAlertRule(userId, project.id, { name: "Disk", metric: "disk", threshold: 50 });
    await checkProjectAlertRules(await row(), usage({ diskUsedMb: 6000 }), null, NOW, fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await ruleRows())[0]).toMatchObject({ firedAt: NOW, mutedFire: true });
    expect((await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "alert_rule.fire"))).at(-1)).toMatchObject({ userId });
    // 40% disk is back under the 50% threshold: the recovery clock starts.
    await checkProjectAlertRules(await row(), usage({ diskUsedMb: 4000 }), null, new Date(NOW.getTime() + MINUTE), fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await ruleRows())[0].firedAt).toBeNull();
    await clean();
  });

  it("ignores a disabled rule", async () => {
    await clean();
    await createAlertRule(userId, project.id, { name: "Off", metric: "cpu", threshold: 5, enabled: false });
    await checkProjectAlertRules(await row(), usage(), null, NOW, vi.fn(okFetch));
    expect((await ruleRows())[0]).toMatchObject({ breachStartedAt: null, firedAt: null });
  });

  it("fires on response time and keeps its state through a pass with no reading", async () => {
    await clean();
    await routeAlerts();
    const fetcher = vi.fn(okFetch);
    await createAlertRule(userId, project.id, { name: "Slow", metric: "response_ms", threshold: 1000 });
    const slow = status([...running, "EGG_HTTP=200 1.20"]);
    await checkProjectAlertRules(await row(), usage(), slow, NOW, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await ruleRows())[0].firedAt).not.toBeNull();
    // The probe could not read the response time: nothing either way.
    await checkProjectAlertRules(await row(), usage(), null, new Date(NOW.getTime() + MINUTE), fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await ruleRows())[0].firedAt).not.toBeNull();
    // Fast again (50ms, under the 1000ms threshold): resolves.
    await checkProjectAlertRules(await row(), usage(), status([...running, "EGG_HTTP=200 0.05"]), new Date(NOW.getTime() + 2 * MINUTE), fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect((await ruleRows())[0].firedAt).toBeNull();
  });
});

// ------------------------------------------------------ notification destinations

describe("notification destinations", () => {
  const SLACK = "https://hooks.slack.com/services/A1B2C3/D4E5F6/GhiJklMn";
  const failingFetch: Fetcher = () => Promise.resolve(new Response(null, { status: 500 }));
  const clean = async () => {
    await ctx.db.delete(schema.notificationDeliveries);
    await ctx.db.delete(schema.notificationDestinations).where(eq(schema.notificationDestinations.userId, userId));
    await reset();
  };

  async function finishedDeployment(state: "ready" | "error", marker: string) {
    const dep = await deployBranch(userId, project.id);
    const finishedAt = new Date();
    await ctx.db
      .update(schema.deployments)
      .set({ state, branch: marker, commitMessage: marker, startedAt: new Date(finishedAt.getTime() - 5000), finishedAt, error: state === "error" ? `${marker} failed` : null })
      .where(eq(schema.deployments.id, dep.id));
    return dep.id;
  }

  it("keeps the target sealed and shows only the host", async () => {
    await clean();
    const d = await createNotificationDestination(userId, { name: "Ops", kind: "discord", url: DISCORD });
    expect(d).toMatchObject({ name: "Ops", kind: "discord", host: "discord.com", enabled: true });
    const stored = (await ctx.db.select().from(schema.notificationDestinations).where(eq(schema.notificationDestinations.id, d.id)).get())!;
    expect(stored.targetEnc).not.toContain("discord.com");
    expect(JSON.stringify(await listNotificationDestinations(userId))).not.toContain(DISCORD);
    await expect(updateNotificationDestination(otherUserId, d.id, { name: "X" })).rejects.toMatchObject({ status: 404 });
    const renamed = await updateNotificationDestination(userId, d.id, { name: "Ops channel" });
    expect(renamed).toMatchObject({ name: "Ops channel", host: "discord.com" });
    await deleteNotificationDestination(userId, d.id);
    expect(await ctx.db.select().from(schema.notificationDestinations).where(eq(schema.notificationDestinations.id, d.id))).toHaveLength(0);
  });

  it("validates the target URL for the kind", async () => {
    await clean();
    // A Discord destination holding a Slack URL would post Discord payloads
    // where Slack cannot read them, so the kinds must match.
    await expect(
      createNotificationDestination(userId, { name: "W", kind: "discord", url: SLACK })
    ).rejects.toMatchObject({ status: 400, message: "Use a Discord incoming webhook URL." });
    await expect(
      createNotificationDestination(userId, { name: "W", kind: "slack", url: DISCORD })
    ).rejects.toMatchObject({ status: 400, message: "Use a Slack incoming webhook URL." });
    await expect(
      createNotificationDestination(userId, { name: "W", kind: "discord", url: "https://example.com/hook" })
    ).rejects.toMatchObject({ status: 400, message: "Only Discord and Slack incoming webhook URLs are supported." });
    await expect(
      createNotificationDestination(userId, { name: "W", kind: "webhook", url: "http://insecure.example.com/hook" })
    ).rejects.toMatchObject({ status: 400, message: "The URL must start with https://." });
    await expect(
      createNotificationDestination(userId, { name: "W", kind: "webhook", url: "https://127.0.0.1/hook" })
    ).rejects.toMatchObject({ status: 400, message: "Use a domain name, not an IP address." });
    const ok = await createNotificationDestination(userId, { name: "H", kind: "webhook", url: "https://hooks.example.test/egg" });
    expect(ok).toMatchObject({ kind: "webhook", host: "hooks.example.test" });
  });

  it("sends a test message and records the outcome in the ledger", async () => {
    await clean();
    const d = await createNotificationDestination(userId, { name: "Ops", kind: "discord", url: DISCORD });
    const good = await sendTestDestination(userId, d.id, okFetch);
    expect(good).toMatchObject({ destinationId: d.id, event: "destination.test", status: "success", attempts: 1, projectId: null });
    const ledger = await ctx.db.select().from(schema.notificationDeliveries).where(eq(schema.notificationDeliveries.destinationId, d.id));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ status: "success", attempts: 1, lastErrorCode: null });
    expect(ledger[0].finishedAt).not.toBeNull();
    // A destination that answers 500 fails with a short code, never a body.
    const bad = await sendTestDestination(userId, d.id, vi.fn(() => Promise.resolve(new Response(null, { status: 500 }))));
    expect(bad).toMatchObject({ status: "failed", lastErrorCode: "notify_failed" });
    // A dead network fails too, without throwing.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dead = await sendTestDestination(userId, d.id, vi.fn(() => Promise.reject(new Error("network down"))));
    warn.mockRestore();
    expect(dead).toMatchObject({ status: "failed", lastErrorCode: "internal" });
    const testAudits = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "destination.test"));
    expect(testAudits.at(-1)).toMatchObject({ userId });
  });

  it("forgets that a rule was firing when it is disabled or given another metric", async () => {
    await clean();
    const rule = await createAlertRule(userId, project.id, { name: "Hot", metric: "cpu", threshold: 90 });
    const fire = () => ctx.db.update(schema.alertRules).set({ firedAt: new Date() }).where(eq(schema.alertRules.id, rule.id));
    await fire();
    expect(await updateAlertRule(userId, project.id, rule.id, { threshold: 95 })).toMatchObject({ firing: true });
    expect(await updateAlertRule(userId, project.id, rule.id, { enabled: false })).toMatchObject({ firing: false });
    await updateAlertRule(userId, project.id, rule.id, { enabled: true });
    await fire();
    expect(await updateAlertRule(userId, project.id, rule.id, { metric: "memory" })).toMatchObject({ firing: false });
  });

  it("stops sending to a former owner's destination after a transfer", async () => {
    await clean();
    const dest = await createNotificationDestination(userId, { name: "Old owner", kind: "discord", url: DISCORD });
    await setProjectNotificationDestination(userId, project.id, dest.id, { events: ["alerts"] });
    const next = await upsertUser({ id: "alerts-next-owner", name: "Next", email: null, slackId: null });
    const move = (to: string) => ctx.db.update(schema.projects).set({ userId: to }).where(eq(schema.projects.id, project.id));
    const fetcher = vi.fn(okFetch);
    await move(next.id);
    try {
      await notifyDestinations(project, "alerts", "alert.down", { title: "t", detail: "d", link: "l" }, fetcher);
      expect(fetcher).not.toHaveBeenCalled();
      expect(await listProjectNotificationDestinations(next.id, project.id)).toEqual([]);
    } finally {
      await move(userId);
    }
  });

  it("replays failed deployment deliveries with their source data", async () => {
    await clean();
    const destination = await createNotificationDestination(userId, { name: "Ops", kind: "discord", url: DISCORD });
    await setProjectNotificationDestination(userId, project.id, destination.id, { events: ["deployments"] });
    await clearNotifications(userId, project.id);
    const first = await finishedDeployment("ready", "replay-ready");
    const second = await finishedDeployment("error", "replay-error");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await notifyDeploymentFinished(first, failingFetch);
    await notifyDeploymentFinished(second, failingFetch);
    warn.mockRestore();

    const messages: string[] = [];
    const replayFetch: Fetcher = (_url, init) => {
      const body = JSON.parse(String(init.body)) as { content: string };
      messages.push(body.content);
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    const result = await replayDestinationEvents(userId, destination.id, { fetcher: replayFetch });

    expect(result).toMatchObject({ destinationId: destination.id, replayed: 2, skipped: 0, failures: [] });
    expect(messages).toHaveLength(2);
    expect(messages.some((message) => message.includes("replay-ready"))).toBe(true);
    expect(messages.some((message) => message.includes("replay-error"))).toBe(true);
  });

  it("replays a failed alert delivery from its alert event row", async () => {
    await clean();
    const destination = await createNotificationDestination(userId, { name: "Alerts", kind: "discord", url: DISCORD });
    await setProjectNotificationDestination(userId, project.id, destination.id, { events: ["alerts"] });
    await clearNotifications(userId, project.id);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await openAlert(await row(), "down", "Health checks timed out.", new Date(), failingFetch);
    warn.mockRestore();

    let message = "";
    const replayFetch: Fetcher = (_url, init) => {
      message = (JSON.parse(String(init.body)) as { content: string }).content;
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    const result = await replayDestinationEvents(userId, destination.id, { fetcher: replayFetch });
    expect(result).toMatchObject({ replayed: 1, skipped: 0, failures: [] });
    expect(message).toContain("Health checks timed out.");
  });

  it("replays a failed custom rule alert while the source rule still exists", async () => {
    await clean();
    const destination = await createNotificationDestination(userId, { name: "Alerts", kind: "discord", url: DISCORD });
    await setProjectNotificationDestination(userId, project.id, destination.id, { events: ["alerts"] });
    const rule = await createAlertRule(userId, project.id, { name: "CPU ceiling", metric: "cpu", threshold: 80 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await announceRuleAlert(await row(), rule, "fire", "CPU reached 93%.", failingFetch);
    warn.mockRestore();

    let message = "";
    const replayFetch: Fetcher = (_url, init) => {
      message = (JSON.parse(String(init.body)) as { content: string }).content;
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    const result = await replayDestinationEvents(userId, destination.id, { fetcher: replayFetch });
    expect(result).toMatchObject({ replayed: 1, skipped: 0, failures: [] });
    expect(message).toContain("CPU reached 93%.");
  });

  it("skips a failed deployment delivery when its deployment row was deleted", async () => {
    await clean();
    const destination = await createNotificationDestination(userId, { name: "Ops", kind: "discord", url: DISCORD });
    await setProjectNotificationDestination(userId, project.id, destination.id, { events: ["deployments"] });
    await clearNotifications(userId, project.id);
    const deploymentId = await finishedDeployment("ready", "deleted-before-replay");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await notifyDeploymentFinished(deploymentId, failingFetch);
    warn.mockRestore();
    await ctx.db.delete(schema.deployments).where(eq(schema.deployments.id, deploymentId));

    const fetcher = vi.fn(okFetch);
    await expect(replayDestinationEvents(userId, destination.id, { fetcher })).resolves.toMatchObject({
      destinationId: destination.id,
      replayed: 0,
      skipped: 1,
      failures: [],
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("replays oldest first, so the channel reads in order", async () => {
    await clean();
    const destination = await createNotificationDestination(userId, { name: "Alerts", kind: "discord", url: DISCORD });
    await setProjectNotificationDestination(userId, project.id, destination.id, { events: ["alerts"] });
    await clearNotifications(userId, project.id);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const detail of ["first outage", "second outage", "third outage"]) {
      await openAlert(await row(), "down", detail, new Date(), failingFetch);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    warn.mockRestore();
    const sent: string[] = [];
    await replayDestinationEvents(userId, destination.id, {
      limit: 2,
      fetcher: (_url, init) => {
        sent.push((JSON.parse(String(init.body)) as { content: string }).content.split("\n")[1]);
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    });
    expect(sent).toEqual(["first outage", "second outage"]);
  });

  it("refuses replay while the destination is disabled", async () => {
    await clean();
    const destination = await createNotificationDestination(userId, {
      name: "Paused",
      kind: "discord",
      url: DISCORD,
      enabled: false,
    });
    await expect(replayDestinationEvents(userId, destination.id)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("Enable this notification destination"),
    });
  });

  it("does not let rows that cannot be rebuilt use up the replay limit", async () => {
    await clean();
    const destination = await createNotificationDestination(userId, { name: "Ops", kind: "discord", url: DISCORD });
    // Well in the past, so the delivery made below is newer than all of them on any machine.
    const createdAt = new Date(Date.now() - 60_000);
    await ctx.db.insert(schema.notificationDeliveries).values(
      Array.from({ length: 55 }, (_, index) => ({
        id: `replay-limit-${index}`,
        destinationId: destination.id,
        projectId: project.id,
        event: "alert.rule",
        status: "failed" as const,
        attempts: 1,
        lastErrorCode: "notify_failed",
        createdAt: new Date(createdAt.getTime() + index),
        finishedAt: new Date(createdAt.getTime() + index),
      }))
    );

    await setProjectNotificationDestination(userId, project.id, destination.id, { events: ["deployments"] });
    await clearNotifications(userId, project.id);
    // Newer than all of those, so it is reached only after them.
    const deploymentId = await finishedDeployment("error", "behind-the-dead-rows");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await notifyDeploymentFinished(deploymentId, failingFetch);
    warn.mockRestore();

    const fetcher = vi.fn(okFetch);
    const result = await replayDestinationEvents(userId, destination.id, { limit: 1, fetcher });
    expect(result).toMatchObject({ replayed: 1, skipped: 55, failures: [] });
  });

  it("caps replay sends at twenty-five per call", async () => {
    await clean();
    const destination = await createNotificationDestination(userId, { name: "Alerts", kind: "discord", url: DISCORD });
    await setProjectNotificationDestination(userId, project.id, destination.id, { events: ["alerts"] });
    await clearNotifications(userId, project.id);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let index = 0; index < 26; index++) {
      await openAlert(await row(), "down", `Failure ${index}`, new Date(Date.now() - 60_000 + index), failingFetch);
    }
    warn.mockRestore();

    const fetcher = vi.fn(okFetch);
    const result = await replayDestinationEvents(userId, destination.id, { limit: 50, fetcher });
    expect(result).toMatchObject({ replayed: 25, skipped: 0, failures: [] });
    expect(fetcher).toHaveBeenCalledTimes(25);
  });

  it("reports delivery failures in the replay summary without throwing", async () => {
    await clean();
    const destination = await createNotificationDestination(userId, { name: "Ops", kind: "discord", url: DISCORD });
    await setProjectNotificationDestination(userId, project.id, destination.id, { events: ["deployments"] });
    await clearNotifications(userId, project.id);
    const deploymentId = await finishedDeployment("error", "failure-summary");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await notifyDeploymentFinished(deploymentId, failingFetch);
    const originalFailureIds = (await ctx.db
      .select({ id: schema.notificationDeliveries.id })
      .from(schema.notificationDeliveries)
      .where(eq(schema.notificationDeliveries.destinationId, destination.id))).map((delivery) => delivery.id);
    const result = await replayDestinationEvents(userId, destination.id, { fetcher: failingFetch });
    warn.mockRestore();

    expect(result.destinationId).toBe(destination.id);
    expect(result.replayed).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ errorCode: "notify_failed" });
    expect(originalFailureIds).toEqual([result.failures[0].deliveryId]);
  });

  it("posts JSON to a generic webhook receiver over the checked transport", async () => {
    await clean();
    const d = await createNotificationDestination(userId, { name: "Recv", kind: "webhook", url: "https://hooks.example.test/egg" });
    const bodies: Array<Record<string, unknown>> = [];
    const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
    const transport: Transport = async (req) => {
      expect(req.url.hostname).toBe("hooks.example.test");
      expect(req.headers["X-Egg-Event"]).toBe("destination.test");
      bodies.push(JSON.parse(req.body) as Record<string, unknown>);
      return { status: 200 };
    };
    const good = await sendTestDestination(userId, d.id, okFetch, { lookup, transport });
    expect(good.status).toBe("success");
    expect(bodies[0]).toMatchObject({ event: "destination.test", project: null });
    const refusing: Transport = async () => {
      throw new WebhookSendError("http_500", "upstream said 500");
    };
    const bad = await sendTestDestination(userId, d.id, okFetch, { lookup, transport: refusing });
    expect(bad).toMatchObject({ status: "failed", lastErrorCode: "http_500" });
  });

  it("routes a destination to a project and replaces its event groups", async () => {
    await clean();
    const d = await createNotificationDestination(userId, { name: "Ops", kind: "discord", url: DISCORD });
    const first = await setProjectNotificationDestination(userId, project.id, d.id, { events: ["alerts"] });
    expect(first).toMatchObject({ destination: { id: d.id }, events: ["alerts"] });
    const again = await setProjectNotificationDestination(userId, project.id, d.id, { events: ["deployments", "alerts"] });
    expect(again.events).toEqual(["deployments", "alerts"]);
    const listed = await listProjectNotificationDestinations(userId, project.id);
    expect(listed).toHaveLength(1);
    expect(listed[0].events).toEqual(["deployments", "alerts"]);
    const routeAudits = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "destination.route"));
    expect(routeAudits.at(-1)).toMatchObject({ userId, target: project.id });
    await removeProjectNotificationDestination(userId, project.id, d.id);
    expect(await listProjectNotificationDestinations(userId, project.id)).toHaveLength(0);
    await expect(removeProjectNotificationDestination(userId, project.id, d.id)).rejects.toMatchObject({ status: 404 });
  });

  it("refuses unknown destinations, other owners' routes, and too many routes", async () => {
    await clean();
    await expect(setProjectNotificationDestination(userId, project.id, "nope", { events: ["alerts"] })).rejects.toMatchObject({ status: 404 });
    const d = await createNotificationDestination(userId, { name: "Ops", kind: "discord", url: DISCORD });
    await expect(setProjectNotificationDestination(otherUserId, project.id, d.id, { events: ["alerts"] })).rejects.toMatchObject({ status: 404 });
    await expect(listProjectNotificationDestinations(otherUserId, project.id)).rejects.toMatchObject({ status: 404 });
    for (let i = 0; i < MAX_ROUTES_PER_PROJECT; i++) {
      const extra = await createNotificationDestination(userId, { name: `D${i}`, kind: "discord", url: DISCORD });
      await setProjectNotificationDestination(userId, project.id, extra.id, { events: ["alerts"] });
    }
    const oneMore = await createNotificationDestination(userId, { name: "One more", kind: "discord", url: DISCORD });
    await expect(setProjectNotificationDestination(userId, project.id, oneMore.id, { events: ["alerts"] })).rejects.toMatchObject({ status: 409 });
  });

  it("sends each event group only to the destinations routed for it", async () => {
    await clean();
    const deployD = await createNotificationDestination(userId, { name: "Deploys", kind: "discord", url: DISCORD });
    const alertD = await createNotificationDestination(userId, { name: "Alerts", kind: "slack", url: SLACK });
    await setProjectNotificationDestination(userId, project.id, deployD.id, { events: ["deployments"] });
    await setProjectNotificationDestination(userId, project.id, alertD.id, { events: ["alerts"] });
    const fetcher = vi.fn(okFetch);
    const p = await row();
    await notifyDestinations(p, "deployments", "deployment.succeeded", { title: "t", detail: "d", link: "l" }, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const ledger = await ctx.db
      .select()
      .from(schema.notificationDeliveries)
      .where(eq(schema.notificationDeliveries.destinationId, deployD.id));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ event: "deployment.succeeded", status: "success", projectId: project.id });
    await notifyDestinations(p, "alerts", "alert.rule", { title: "t", detail: "d", link: "l" }, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    // A disabled destination is routed but receives nothing.
    await updateNotificationDestination(userId, alertD.id, { enabled: false });
    await notifyDestinations(p, "alerts", "alert.rule", { title: "t", detail: "d", link: "l" }, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    // Deleting the destination takes its routes with it; the other one stays.
    await deleteNotificationDestination(userId, deployD.id);
    const left = await listProjectNotificationDestinations(userId, project.id);
    expect(left).toHaveLength(1);
    expect(left[0].destination.id).toBe(alertD.id);
  });

  async function routed(events: ("deployments" | "alerts")[]) {
    const d = await createNotificationDestination(userId, { name: "Ops", kind: "slack", url: SLACK });
    await setProjectNotificationDestination(userId, project.id, d.id, { events });
    return d;
  }
  /** The project's own webhook is gone (404); everything else answers. */
  const deadWebhook = (sent: string[]): Fetcher => (url) => {
    sent.push(url);
    return Promise.resolve(new Response(null, { status: url === DISCORD ? 404 : 204 }));
  };

  it("still reaches destinations when the project webhook is dead", async () => {
    await clean();
    await setNotifications(userId, project.id, { url: DISCORD, on: "all" });
    await routed(["deployments", "alerts"]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sent: string[] = [];
    await notifyDeploymentFinished(await finishedDeployment("error", "dead-hook"), deadWebhook(sent));
    expect(sent).toEqual([DISCORD, SLACK]);
    sent.length = 0;
    await openAlert(await row(), "down", "No answer.", new Date(), deadWebhook(sent));
    expect(sent).toEqual([DISCORD, SLACK]);
    warn.mockRestore();
  });

  it("keeps sending successful deploys to destinations while the project webhook takes failures only", async () => {
    await clean();
    await setNotifications(userId, project.id, { url: DISCORD, on: "failures" });
    await routed(["deployments"]);
    const fetcher = vi.fn(okFetch);
    await notifyDeploymentFinished(await finishedDeployment("ready", "quiet-hook"), fetcher);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([SLACK]);
    await setNotifications(userId, project.id, { url: DISCORD, on: "all" });
  });

  it("drops the webhook's failures-only choice once the webhook is removed", async () => {
    await clean();
    await setNotifications(userId, project.id, { url: DISCORD, on: "failures" });
    await clearNotifications(userId, project.id);
    await routed(["deployments"]);
    const fetcher = vi.fn(okFetch);
    await notifyDeploymentFinished(await finishedDeployment("ready", "no-hook"), fetcher);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([SLACK]);
    await setNotifications(userId, project.id, { url: DISCORD, on: "all" });
  });

  it("sends a regression to destinations without a project webhook, and can replay it", async () => {
    await clean();
    await clearNotifications(userId, project.id);
    const d = await routed(["deployments"]);
    const dep = await finishedDeployment("ready", "regressed");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await notifyDeployRegressed(dep, ["Response time doubled."], failingFetch);
    warn.mockRestore();
    const bodies: string[] = [];
    const fetcher: Fetcher = (_url, init) => {
      bodies.push(String(init.body));
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    await expect(replayDestinationEvents(userId, d.id, { fetcher })).resolves.toMatchObject({ replayed: 1, skipped: 0 });
    expect(bodies[0]).toContain("Response time doubled.");
    await setNotifications(userId, project.id, { url: DISCORD, on: "all" });
  });

  it("replays a failed delivery only until it gets through", async () => {
    await clean();
    await clearNotifications(userId, project.id);
    const d = await routed(["deployments"]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await notifyDeploymentFinished(await finishedDeployment("error", "replay-once"), failingFetch);
    await replayDestinationEvents(userId, d.id, { fetcher: failingFetch });
    warn.mockRestore();
    const rows = () => ctx.db.select().from(schema.notificationDeliveries);
    expect(await rows()).toEqual([expect.objectContaining({ status: "failed", attempts: 2 })]);

    const fetcher = vi.fn(okFetch);
    const both = await Promise.all([
      replayDestinationEvents(userId, d.id, { fetcher }),
      replayDestinationEvents(userId, d.id, { fetcher }),
    ]);
    expect(both.reduce((n, r) => n + r.replayed, 0)).toBe(1);
    await expect(replayDestinationEvents(userId, d.id, { fetcher })).resolves.toMatchObject({ replayed: 0 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await rows()).toEqual([expect.objectContaining({ status: "success", attempts: 3, lastErrorCode: null })]);
    await setNotifications(userId, project.id, { url: DISCORD, on: "all" });
  });

  it("keeps 30 days of deliveries and closes cut-off pendings", async () => {
    await clean();
    const d = await createNotificationDestination(userId, { name: "Ops", kind: "discord", url: DISCORD });
    const DAY = 86_400_000;
    const now = new Date("2026-06-01T00:00:00Z");
    const add = (id: string, ageMs: number, status: "pending" | "success") =>
      ctx.db.insert(schema.notificationDeliveries).values({
        id,
        destinationId: d.id,
        projectId: null,
        event: "destination.test",
        status,
        attempts: status === "pending" ? 0 : 1,
        createdAt: new Date(now.getTime() - ageMs),
      });
    await add("old-success", 40 * DAY, "success");
    await add("stale-pending", DAY, "pending");
    await add("fresh-pending", 0, "pending");
    // An old delivery being sent again is as new as that attempt.
    await add("replaying", DAY, "pending");
    await ctx.db.update(schema.notificationDeliveries).set({ finishedAt: now }).where(eq(schema.notificationDeliveries.id, "replaying"));
    await pruneNotificationDeliveries(now);
    const rows = await ctx.db.select().from(schema.notificationDeliveries);
    expect(rows.map((r) => r.id).sort()).toEqual(["fresh-pending", "replaying", "stale-pending"]);
    expect(rows.find((r) => r.id === "replaying")).toMatchObject({ status: "pending" });
    expect(rows.find((r) => r.id === "stale-pending")).toMatchObject({ status: "failed", lastErrorCode: "interrupted" });
    expect(rows.find((r) => r.id === "stale-pending")?.finishedAt).not.toBeNull();
    expect(rows.find((r) => r.id === "fresh-pending")).toMatchObject({ status: "pending" });
  });
});
