import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { audit } from "@/server/audit";
import { getDb, schema } from "@/server/db";
import { APP_STOPPED_CODE, APP_STOPPED_MESSAGE } from "@/lib/app-stopped";
import { HttpError } from "@/server/http";
import { invalidateStatusPage } from "@/server/status-tags";

/**
 * Whether an app is meant to be running. `stopped_at` is the owner's decision, not a reading: it stays set
 * until someone starts the app with Start (the start lifecycle action, `egg ops start`), and while it is set
 * monitoring leaves the app alone. Nothing else starts it: not a push, a deploy hook, an archive upload, a deploy
 * or rollback, a restart or a reboot. Those are refused or skipped with the message below.
 */

/** The answer for anything that would deploy or restart a stopped app. */
export { APP_STOPPED_CODE, APP_STOPPED_MESSAGE };
/** What a push answers when it would have deployed a stopped app. */
export const STOPPED_PUSH_NOTE = "skipped stopped project: press Start in its settings to run it again";
export const appStoppedError = () => new HttpError(409, APP_STOPPED_MESSAGE, APP_STOPPED_CODE);

/** Whether the owner has stopped the app. Reads the row, so a project object loaded earlier cannot be stale. */
export async function isAppStopped(projectId: string, db?: Pick<Awaited<ReturnType<typeof getDb>>, "select">): Promise<boolean> {
  const row = await (db ?? (await getDb()))
    .select({ stoppedAt: schema.projects.stoppedAt })
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId))
    .get();
  return Boolean(row?.stoppedAt);
}

/** Refuse work that would start the app while its owner has it stopped. */
export async function assertAppNotStopped(projectId: string, db?: Pick<Awaited<ReturnType<typeof getDb>>, "select">) {
  if (await isAppStopped(projectId, db)) throw appStoppedError();
}

/** systemd waits up to 90 seconds for a service to end before it kills it. */
export const STOP_TIMEOUT_MS = 120_000;

type MonitoredState = Pick<typeof schema.projects.$inferSelect, "monitorState" | "stoppedAt">;

/** The monitor state to show: the last check says nothing about an app that was stopped after it. */
export function shownMonitorState(p: MonitoredState): MonitoredState["monitorState"] {
  return p.stoppedAt ? "unknown" : p.monitorState;
}

async function setStoppedAt(projectId: string, stoppedAt: Date | null) {
  const db = await getDb();
  const now = new Date();
  const row = await db
    .update(schema.projects)
    // Failed checks from before the stop do not count against the app when it starts again.
    .set({
      stoppedAt,
      monitorFailures: 0,
      // What the last check saw says nothing about an app that was stopped after it, or about one just started.
      ...(stoppedAt ? { monitorState: "unknown" as const, monitorSince: null } : {}),
      updatedAt: now,
    })
    .where(eq(schema.projects.id, projectId))
    .returning({ statusKey: schema.projects.statusKey, userId: schema.projects.userId })
    .get();
  if (stoppedAt) {
    await closeAlertsQuietly(projectId, now);
    await endOutage(projectId, row?.userId ?? null);
  }
  await invalidateStatusPage(row?.statusKey ?? null);
}

/** The audit actions that say what the monitor saw, and so bound an outage or a gap in the checks. */
export const MONITOR_EVENTS = ["monitor.down", "monitor.up", "monitor.stopped", "monitor.unreachable", "monitor.reachable"] as const;

/** An outage that was open ends here. Without this it reopens on the public status page at the next Start. */
async function endOutage(projectId: string, userId: string | null) {
  const db = await getDb();
  const last = await db
    .select({ action: schema.auditLog.action })
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.target, projectId), inArray(schema.auditLog.action, [...MONITOR_EVENTS])))
    .orderBy(desc(schema.auditLog.at), desc(schema.auditLog.id))
    .limit(1)
    .get();
  if (last?.action === "monitor.down" || last?.action === "monitor.unreachable") await audit(userId, "monitor.stopped", projectId);
}

/**
 * Close what was open when the owner stopped the app, without telling anyone: they did it, and a "back up" message
 * for an app that is still off would be wrong. History keeps the alert with its closing time.
 */
async function closeAlertsQuietly(projectId: string, at: Date) {
  const db = await getDb();
  await db
    .update(schema.alertEvents)
    .set({ resolvedAt: at })
    .where(and(
      eq(schema.alertEvents.projectId, projectId),
      // Deploy results are single events that never resolve.
      inArray(schema.alertEvents.type, ["down", "disk", "memory", "cpu", "rule"]),
      isNull(schema.alertEvents.resolvedAt),
    ));
  await db
    .update(schema.alertRules)
    .set({ breachStartedAt: null, recoveredAt: null, firedAt: null, status: "ok", breachSince: null, recoverSince: null })
    .where(eq(schema.alertRules.projectId, projectId));
}

export const markAppStopped = (projectId: string, at = new Date()) => setStoppedAt(projectId, at);
export const markAppStarted = (projectId: string) => setStoppedAt(projectId, null);

/** The production deployment that start and stop act on, or null when none is live. Check access to the project first. */
export async function currentProductionId(projectId: string): Promise<string | null> {
  const db = await getDb();
  const row = await db
    .select({ id: schema.deployments.id })
    .from(schema.deployments)
    .where(and(
      eq(schema.deployments.projectId, projectId),
      eq(schema.deployments.env, "production"),
      eq(schema.deployments.state, "ready"),
      eq(schema.deployments.isCurrent, true),
      eq(schema.deployments.cleanedUp, false),
    ))
    .get();
  return row?.id ?? null;
}

/** A deployment starts the service itself, so stopping or starting underneath it would make it fail. */
export async function assertNoActiveDeployment(projectId: string) {
  const db = await getDb();
  const active = await db
    .select({ id: schema.deployments.id })
    .from(schema.deployments)
    .where(and(
      eq(schema.deployments.projectId, projectId),
      eq(schema.deployments.env, "production"),
      inArray(schema.deployments.state, ["queued", "building", "deploying"]),
    ))
    .get();
  if (active) {
    throw new HttpError(409, "A production deployment is running for this project. Cancel it or wait for it to finish first.", "conflict");
  }
}
