import { and, asc, desc, eq, gte, isNull, like, lt, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import { audit } from "@/server/audit";
import { assertCleanupAllowsWork } from "@/server/cleanup-guards";
import { config } from "@/server/config";
import { newId, open, seal } from "@/server/crypto";
import { getDb, schema, withLockRetry } from "@/server/db";
import type { AlertMetric, AlertType, DestinationKind, NotificationEvent } from "@/server/db/schema";
import { sendEventEmailsForProject } from "@/server/notification-emails";
import { HttpError, notFound } from "@/server/http";
import { getProjectForUser } from "@/server/projects";
import { getSmtpSettings, sendMail as sendSmtpMail, SmtpSendError, type SmtpSettings } from "@/server/smtp";
import {
  parseWebhookUrl,
  safePost,
  WebhookSendError,
  type Lookup,
  type Transport,
} from "@/server/webhook-net";
import { durationText } from "@/lib/status";

/** Notification delivery. Webhook URLs are sealed and host-checked to prevent internal requests. */

type Kind = "discord" | "slack";

const HOSTS: Record<Kind, RegExp> = {
  discord: /^(?:(?:ptb|canary)\.)?discord(?:app)?\.com$/,
  slack: /^hooks\.slack\.com$/,
};
const PATHS: Record<Kind, RegExp> = {
  discord: /^\/api\/webhooks\/\d+\/[\w-]+\/?$/,
  slack: /^\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9]+\/?$/,
};

export function parseNotifyUrl(raw: string): { url: string; kind: Kind } {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new HttpError(400, "That is not a valid URL.", "validation");
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port || u.search || u.hash) {
    throw new HttpError(400, "Use the plain https webhook URL from Discord or Slack.", "validation");
  }
  for (const kind of ["discord", "slack"] as const) {
    if (HOSTS[kind].test(u.hostname) && PATHS[kind].test(u.pathname)) {
      return { url: u.toString(), kind };
    }
  }
  throw new HttpError(
    400,
    "Only Discord and Slack incoming webhook URLs are supported.",
    "validation"
  );
}

export const notifyInput = z.object({
  url: z.string().trim().min(1).max(500),
  /** Left out to keep the stored choice. */
  on: z.enum(["all", "failures"]).optional(),
});

const context = (projectId: string) => `notify:${projectId}`;

export async function setNotifications(userId: string, projectId: string, raw: unknown) {
  const input = notifyInput.parse(raw);
  const project = await getProjectForUser(userId, projectId);
  const { url } = parseNotifyUrl(input.url);
  const on = input.on ?? project.notifyOn;
  const db = await getDb();
  await db
    .update(schema.projects)
    .set({ notifyUrlEnc: seal(url, context(project.id)), notifyOn: on, updatedAt: new Date() })
    .where(eq(schema.projects.id, project.id));
  return notifySummary({ ...project, notifyUrlEnc: "set", notifyOn: on }, url);
}

export async function clearNotifications(userId: string, projectId: string) {
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  await db
    .update(schema.projects)
    .set({ notifyUrlEnc: null, updatedAt: new Date() })
    .where(eq(schema.projects.id, project.id));
}

/** What the UI may show: the service and an "on" setting, never the URL. */
export function notifySummary(
  project: { notifyUrlEnc: string | null; notifyOn: "all" | "failures"; id: string },
  knownUrl?: string
) {
  if (!project.notifyUrlEnc) return null;
  try {
    const url = knownUrl ?? open(project.notifyUrlEnc, context(project.id));
    return { kind: parseNotifyUrl(url).kind, on: project.notifyOn };
  } catch {
    // An unreadable value must not take the settings page down.
    return null;
  }
}

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

type Message = { title: string; detail: string; link: string };

function payload(kind: Kind, m: Message) {
  const text = `${m.title}\n${m.detail}\n${m.link}`;
  if (kind === "discord") {
    return { username: "Egg", content: text, allowed_mentions: { parse: [] } };
  }
  // Escape untrusted Slack text to prevent mentions and forged links; Discord disables mentions separately.
  return { text: text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") };
}

async function post(url: string, kind: Kind, m: Message, fetcher: Fetcher) {
  const res = await fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload(kind, m)),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new HttpError(502, `${kind === "discord" ? "Discord" : "Slack"} answered ${res.status}.`, "notify_failed");
}

const appLink = (path: string) => `${config().APP_URL.replace(/\/$/, "")}${path}`;

/** Post to the project's own Discord or Slack webhook, if it has one. Never throws, so routed destinations still get theirs. */
async function postProjectWebhook(project: { id: string; notifyUrlEnc: string | null }, m: Message, fetcher: Fetcher) {
  try {
    if (!project.notifyUrlEnc) return;
    const { url, kind } = parseNotifyUrl(open(project.notifyUrlEnc, context(project.id)));
    await post(url, kind, m, fetcher);
  } catch (err) {
    console.warn("webhook notification failed", err instanceof Error ? err.message : err);
  }
}

type DeploymentMessageProject = Pick<typeof schema.projects.$inferSelect, "name" | "slug">;

function deploymentNotificationMessage(
  project: DeploymentMessageProject,
  dep: typeof schema.deployments.$inferSelect
): Message {
  const where = dep.env === "production" ? "production" : "a preview";
  const what = dep.commitMessage ? `"${dep.commitMessage.slice(0, 120)}"` : `${dep.source} deployment`;
  const sha = dep.commitSha ? ` ${dep.commitSha.slice(0, 7)}` : "";
  const took = durationText(dep.startedAt, dep.finishedAt);
  return {
    title:
      dep.state === "ready"
        ? `${project.name} is live in ${where}`
        : `${project.name} failed to deploy to ${where}`,
    detail:
      dep.state === "ready"
        ? `${dep.branch}${sha}: ${what} (${took})`
        : `${dep.branch}${sha}: ${(dep.error ?? "The deployment failed.").slice(0, 200)}`,
    link: appLink(`/projects/${project.slug}/deployments/${dep.id}`),
  };
}

/** Send a test message so people can confirm the URL works before relying on it. */
export async function sendTestNotification(
  userId: string,
  projectId: string,
  fetcher: Fetcher = fetch
) {
  const project = await getProjectForUser(userId, projectId);
  if (!project.notifyUrlEnc) throw new HttpError(400, "Add a webhook URL first.", "validation");
  const { url, kind } = parseNotifyUrl(open(project.notifyUrlEnc, context(project.id)));
  await post(
    url,
    kind,
    {
      title: `Test from Egg for ${project.name}`,
      detail: "If you can read this, deployment messages will arrive here.",
      link: appLink(`/projects/${project.slug}`),
    },
    fetcher
  );
}

/** Send after a deployment finishes; notification failures never affect it. Keep legacy delivery behavior. */
export async function notifyDeploymentFinished(deploymentId: string, fetcher: Fetcher = fetch) {
  try {
    const db = await getDb();
    const dep = await db
      .select()
      .from(schema.deployments)
      .where(eq(schema.deployments.id, deploymentId))
      .get();
    if (!dep || (dep.state !== "ready" && dep.state !== "error")) return;
    const project = await db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.id, dep.projectId))
      .get();
    if (!project) return;
    if (!project.alertOnDeploy) return;
    const legacy = project.notifyUrlEnc !== null;
    if (!legacy && (await routesFor(project.id, "deployments")).length === 0) return;

    const message = deploymentNotificationMessage(project, dep);
    const now = new Date();
    const muted = isMuted(project, now);
    await db.insert(schema.alertEvents).values({
      id: newId(),
      projectId: project.id,
      type: "deploy",
      message: `${message.title}. ${message.detail}`.slice(0, 400),
      firedAt: now,
      muted,
    });
    if (muted) return;
    // "Failures only" is a setting of the project's webhook. History and destinations get every result.
    if (project.notifyOn !== "failures" || dep.state !== "ready") await postProjectWebhook(project, message, fetcher);
    await notifyDestinations(
      project,
      "deployments",
      dep.state === "ready" ? "deployment.succeeded" : "deployment.failed",
      message,
      fetcher,
      {},
      { kind: "deployment", id: dep.id }
    );
  } catch (err) {
    console.warn("notification failed", err instanceof Error ? err.message : err);
  }
}

/** Record and send the regression alert; delivery failures never escape. */
export async function notifyDeployRegressed(deploymentId: string, reasons: string[], fetcher: Fetcher = fetch) {
  try {
    const db = await getDb();
    const dep = await db.select().from(schema.deployments).where(eq(schema.deployments.id, deploymentId)).get();
    if (!dep) return;
    const project = await db.select().from(schema.projects).where(eq(schema.projects.id, dep.projectId)).get();
    if (!project) return;
    const now = new Date();
    const muted = isMuted(project, now);
    const title = `${project.name} is slower or less reliable since a deploy`;
    const detail = reasons.join(" ").slice(0, 300);
    const alertEventId = newId();
    await db.insert(schema.alertEvents).values({
      id: alertEventId,
      projectId: project.id,
      type: "deploy",
      message: `${title}. ${detail}`.slice(0, 400),
      firedAt: now,
      muted,
    });
    if (muted || !project.alertOnDeploy) return;
    const message = { title, detail, link: appLink(`/projects/${project.slug}/deployments/${dep.id}`) };
    await postProjectWebhook(project, message, fetcher);
    await notifyDestinations(project, "deployments", "deployment.regressed", message, fetcher, {}, { kind: "alert", id: alertEventId });
  } catch (err) {
    console.warn("regression notification failed", err instanceof Error ? err.message : err);
  }
}

// Alert settings

export type AlertKind = AlertType;
/** The alerts with their own wording: not deploy results, and not the owner's threshold rules. */
type BuiltInAlert = Exclude<AlertKind, "deploy" | "rule">;

/** How long alert history is kept. */
export const ALERT_KEEP_MS = 90 * 24 * 60 * 60 * 1000;

const DEFAULT_LIMIT_PCT = 90;

const percent = (label: string) =>
  z
    .number({ error: `${label} must be a whole number from 1 to 100.` })
    .int(`${label} must be a whole number.`)
    .min(1, `${label} must be at least 1.`)
    .max(100, `${label} cannot be above 100.`);

/** Only the fields that are sent change, so each control can save on its own. */
export const alertSettingsInput = z
  .object({
    diskPct: percent("The disk limit"),
    memoryPct: percent("The memory limit"),
    cpuPct: percent("The CPU limit"),
    failuresBeforeDown: z
      .number({ error: "Failed checks must be a whole number from 1 to 10." })
      .int("Failed checks must be a whole number.")
      .min(1, "Failed checks must be at least 1.")
      .max(10, "Failed checks cannot be above 10."),
    /** Null turns the response time limit off. */
    slowMs: z
      .number({ error: "The response time limit must be a whole number of milliseconds." })
      .int("The response time limit must be a whole number of milliseconds.")
      .min(50, "The response time limit must be at least 50 ms.")
      .max(60_000, "The response time limit cannot be above 60000 ms.")
      .nullable(),
    channels: z
      .object({
        down: z.boolean(),
        recovery: z.boolean(),
        resource: z.boolean(),
        deploy: z.boolean(),
      })
      .partial(),
  })
  .partial();

export const muteInput = z.object({
  duration: z.enum(["1h", "24h", "until_resumed"]),
});

type MuteFields = {
  alertMutedUntil: Date | null;
  alertMutedForever: boolean;
};

/** Pure: whether alerts are paused at this moment. Events are still recorded. */
export function isMuted(p: MuteFields, now = new Date()): boolean {
  return p.alertMutedForever || (p.alertMutedUntil !== null && p.alertMutedUntil.getTime() > now.getTime());
}

/** Pure: the mute columns to store for a chosen duration. */
export function muteFields(
  duration: z.infer<typeof muteInput>["duration"],
  now = new Date()
): MuteFields {
  if (duration === "until_resumed") return { alertMutedUntil: null, alertMutedForever: true };
  const hours = duration === "1h" ? 1 : 24;
  return { alertMutedUntil: new Date(now.getTime() + hours * 3_600_000), alertMutedForever: false };
}

type ProjectRow = typeof schema.projects.$inferSelect;

export type AlertSettings = {
  diskPct: number;
  memoryPct: number;
  cpuPct: number;
  failuresBeforeDown: number;
  slowMs: number | null;
  channels: { down: boolean; recovery: boolean; resource: boolean; deploy: boolean };
  mute: { active: boolean; forever: boolean; until: string | null };
};

export type AlertEventView = {
  id: string;
  type: AlertKind;
  message: string;
  firedAt: string;
  resolvedAt: string | null;
  muted: boolean;
};

export function alertSettingsView(p: ProjectRow, now = new Date()): AlertSettings {
  const active = isMuted(p, now);
  return {
    diskPct: p.alertDiskPct,
    memoryPct: p.alertMemPct,
    cpuPct: p.alertCpuPct,
    failuresBeforeDown: p.alertFailures,
    slowMs: p.alertSlowMs,
    channels: {
      down: p.alertOnDown,
      recovery: p.alertOnRecovery,
      resource: p.alertOnResource,
      deploy: p.alertOnDeploy,
    },
    mute: {
      active,
      forever: p.alertMutedForever,
      until: !p.alertMutedForever && active && p.alertMutedUntil ? p.alertMutedUntil.toISOString() : null,
    },
  };
}

export async function listAlertEvents(
  userId: string,
  projectId: string,
  limit = 50
): Promise<AlertEventView[]> {
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  const rows = await db
    .select()
    .from(schema.alertEvents)
    .where(eq(schema.alertEvents.projectId, project.id))
    .orderBy(desc(schema.alertEvents.firedAt))
    .limit(limit);
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    message: r.message,
    firedAt: r.firedAt.toISOString(),
    resolvedAt: r.resolvedAt ? r.resolvedAt.toISOString() : null,
    muted: r.muted,
  }));
}

export async function getAlerts(userId: string, projectId: string) {
  const project = await getProjectForUser(userId, projectId);
  return {
    settings: alertSettingsView(project),
    history: await listAlertEvents(userId, projectId),
  };
}

export async function setAlertSettings(userId: string, projectId: string, raw: unknown) {
  const input = alertSettingsInput.parse(raw);
  const project = await getProjectForUser(userId, projectId);
  const c = input.channels ?? {};
  const db = await getDb();
  await db
    .update(schema.projects)
    .set({
      ...(input.diskPct !== undefined ? { alertDiskPct: input.diskPct } : {}),
      ...(input.memoryPct !== undefined ? { alertMemPct: input.memoryPct } : {}),
      ...(input.cpuPct !== undefined ? { alertCpuPct: input.cpuPct } : {}),
      ...(input.failuresBeforeDown !== undefined ? { alertFailures: input.failuresBeforeDown } : {}),
      ...(input.slowMs !== undefined ? { alertSlowMs: input.slowMs } : {}),
      ...(c.down !== undefined ? { alertOnDown: c.down } : {}),
      ...(c.recovery !== undefined ? { alertOnRecovery: c.recovery } : {}),
      ...(c.resource !== undefined ? { alertOnResource: c.resource } : {}),
      ...(c.deploy !== undefined ? { alertOnDeploy: c.deploy } : {}),
      updatedAt: new Date(),
    })
    .where(eq(schema.projects.id, project.id));
  return (await getAlerts(userId, projectId)).settings;
}

export async function setMute(
  userId: string,
  projectId: string,
  raw: unknown,
  now = new Date()
) {
  const input = muteInput.parse(raw);
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  await db
    .update(schema.projects)
    .set({ ...muteFields(input.duration, now), updatedAt: now })
    .where(eq(schema.projects.id, project.id));
  return (await getAlerts(userId, projectId)).settings;
}

export async function clearMute(userId: string, projectId: string) {
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  await db
    .update(schema.projects)
    .set({ alertMutedUntil: null, alertMutedForever: false, updatedAt: new Date() })
    .where(eq(schema.projects.id, project.id));
  return (await getAlerts(userId, projectId)).settings;
}

/** What the Projects page needs: the lowest limits in use and which projects are paused. */
export async function alertOverview(userId: string, now = new Date()) {
  const db = await getDb();
  const rows = await db.select().from(schema.projects).where(eq(schema.projects.userId, userId));
  const min = (pick: (p: ProjectRow) => number) =>
    rows.length ? Math.min(...rows.map(pick)) : DEFAULT_LIMIT_PCT;
  return {
    limits: {
      diskPct: min((p) => p.alertDiskPct),
      memoryPct: min((p) => p.alertMemPct),
      cpuPct: min((p) => p.alertCpuPct),
    },
    muted: rows
      .filter((p) => isMuted(p, now))
      .map((p) => ({
        id: p.id,
        slug: p.slug,
        name: p.name,
        until: p.alertMutedForever || !p.alertMutedUntil ? null : p.alertMutedUntil.toISOString(),
      })),
  };
}

/** Drop history older than 90 days. Alerts that are still open are kept. */
export async function pruneAlertEvents(now = new Date()) {
  const db = await getDb();
  const cutoff = new Date(now.getTime() - ALERT_KEEP_MS);
  await db
    .delete(schema.alertEvents)
    .where(
      or(
        lt(schema.alertEvents.resolvedAt, cutoff),
        and(
          isNull(schema.alertEvents.resolvedAt),
          eq(schema.alertEvents.type, "deploy"),
          lt(schema.alertEvents.firedAt, cutoff)
        )
      )
    );
}

// Firing alerts

type AlertProject = Pick<
  ProjectRow,
  | "id"
  | "slug"
  | "name"
  | "workloadKind"
  | "notifyUrlEnc"
  | "alertOnDown"
  | "alertOnRecovery"
  | "alertOnResource"
  | "alertMutedUntil"
  | "alertMutedForever"
>;

const RESOURCE_TITLE: Record<"disk" | "memory" | "cpu" | "job", [string, string]> = {
  disk: ["disk usage is high", "disk usage is back to normal"],
  memory: ["memory usage is high", "memory usage is back to normal"],
  cpu: ["CPU load is high", "CPU load is back to normal"],
  // Job alerts are completed events: they never go through a resolve phase,
  // so both entries describe the same failure.
  job: ["a scheduled job failed", "a scheduled job failed"],
};

function titleFor(
  project: AlertProject,
  type: BuiltInAlert,
  phase: "fire" | "resolve"
): string {
  if (type === "down") {
    // A worker does not answer requests; it runs, or it has stopped.
    const down = project.workloadKind === "worker" ? `${project.name} has stopped` : `${project.name} is not answering`;
    return phase === "fire" ? down : `${project.name} is back up`;
  }
  return `${project.name}: ${RESOURCE_TITLE[type][phase === "fire" ? 0 : 1]}`;
}

/** Send to the webhook if there is one. Never throws. */
async function deliver(
  project: AlertProject,
  type: BuiltInAlert,
  phase: "fire" | "resolve",
  detail: string,
  fetcher: Fetcher,
  title = titleFor(project, type, phase)
) {
  await postProjectWebhook(project, { title, detail, link: appLink(`/projects/${project.slug}`) }, fetcher);
}

/**
 * Record that an alert fired and send it unless its channel is off or alerts
 * are muted. The history row is written either way. It stays open until
 * `resolveAlert`, so the caller fires once per crossing.
 */
export async function openAlert(
  project: AlertProject,
  type: BuiltInAlert,
  message: string,
  now = new Date(),
  fetcher: Fetcher = fetch,
  /** Said instead of the usual wording for this type. */
  title = titleFor(project, type, "fire")
) {
  const db = await getDb();
  const muted = isMuted(project, now);
  const alertEventId = newId();
  await db.insert(schema.alertEvents).values({
    id: alertEventId,
    projectId: project.id,
    type,
    message: message.slice(0, 400),
    firedAt: now,
    muted,
  });
  const channel = type === "down" ? project.alertOnDown : project.alertOnResource;
  if (channel && !muted) {
    await deliver(project, type, "fire", message, fetcher, title);
    await notifyDestinations(project, "alerts", `alert.${type}`, {
      title,
      detail: message,
      link: appLink(`/projects/${project.slug}`),
    }, fetcher, {}, { kind: "alert", id: alertEventId });
  }
}

/**
 * Close the open alert of this type and say it is over. Nothing is sent when
 * the channel is off, alerts are muted now, or the alert was muted when it
 * fired (the webhook never heard about it).
 */
export async function resolveAlert(
  project: AlertProject,
  type: BuiltInAlert,
  message: string,
  now = new Date(),
  fetcher: Fetcher = fetch,
  title = titleFor(project, type, "resolve")
) {
  const db = await getDb();
  const where = and(
    eq(schema.alertEvents.projectId, project.id),
    eq(schema.alertEvents.type, type),
    isNull(schema.alertEvents.resolvedAt)
  );
  const rows = await db
    .update(schema.alertEvents)
    .set({ resolvedAt: now })
    .where(where)
    .returning({ id: schema.alertEvents.id, muted: schema.alertEvents.muted });
  if (!rows.length) return;
  const channel = type === "down" ? project.alertOnRecovery : project.alertOnResource;
  if (channel && !isMuted(project, now) && !rows.some((r) => r.muted)) {
    await deliver(project, type, "resolve", message, fetcher, title);
    await notifyDestinations(project, "alerts", `alert.${type}.resolved`, {
      title,
      detail: message,
      link: appLink(`/projects/${project.slug}`),
    }, fetcher, {}, { kind: "alert", id: rows[0].id });
  }
}

/** A scheduled run failed: tell the webhook and the routed destinations. The history row is already written. */
export async function announceJobFailure(
  project: { id: string; slug: string; name: string; notifyUrlEnc: string | null },
  alertEventId: string,
  detail: string,
  fetcher: Fetcher = fetch
) {
  const message = { title: `${project.name}: scheduled job failed`, detail, link: appLink(`/projects/${project.slug}`) };
  await postProjectWebhook(project, message, fetcher);
  await notifyDestinations(project, "alerts", "alert.job", message, fetcher, {}, { kind: "alert", id: alertEventId });
}

/** The start of the history ids of one threshold rule, so its open entry can be found again. */
export const ruleAlertPrefix = (ruleId: string) => `rule:${ruleId}:`;

/**
 * A threshold rule from Settings fired or recovered: keep it in the history, then tell the webhook and
 * destinations unless alerts are muted, now or when it fired.
 */
export async function recordRuleAlert(
  project: AlertProject,
  rule: { id: string; name: string },
  phase: "fire" | "resolve",
  detail: string,
  now = new Date(),
  fetcher: Fetcher = fetch
) {
  const db = await getDb();
  let muted = isMuted(project, now);
  if (phase === "fire") {
    await db.insert(schema.alertEvents).values({
      id: `${ruleAlertPrefix(rule.id)}${newId()}`,
      projectId: project.id,
      type: "rule",
      message: detail.slice(0, 400),
      firedAt: now,
      muted,
    });
  } else {
    const closed = await db
      .update(schema.alertEvents)
      .set({ resolvedAt: now })
      .where(and(
        eq(schema.alertEvents.projectId, project.id),
        like(schema.alertEvents.id, `${ruleAlertPrefix(rule.id)}%`),
        isNull(schema.alertEvents.resolvedAt)
      ))
      .returning({ muted: schema.alertEvents.muted });
    if (!closed.length) return;
    muted = muted || closed.some((row) => row.muted);
  }
  if (muted) return;
  await postProjectWebhook(project, {
    title: phase === "fire" ? `${project.name}: ${rule.name} fired` : `${project.name}: ${rule.name} recovered`,
    detail,
    link: appLink(`/projects/${project.slug}`),
  }, fetcher);
  await announceRuleAlert(project, rule, phase, detail, fetcher);
}

// Alert rules

/** How many custom rules one project may have. */
export const MAX_ALERT_RULES_PER_PROJECT = 20;

const holdSecondsField = z
  .number({ error: "Durations must be whole seconds from 0 to 86400." })
  .int("Durations must be whole seconds.")
  .min(0, "Durations cannot be negative.")
  .max(86_400, "Durations cannot be longer than a day.");

const ruleNameField = z
  .string({ error: "Give the rule a name." })
  .trim()
  .min(1, "Give the rule a name.")
  .max(60, "Names are at most 60 characters.");

export const alertRuleInput = z.object({
  name: ruleNameField,
  metric: z.enum(schema.ALERT_METRICS),
  /** Whole percents for cpu, memory and disk; 50 to 60000 ms for response_ms. */
  threshold: z
    .number({ error: "The threshold must be a whole number." })
    .int("The threshold must be a whole number."),
  /** How long the metric must stay over the threshold before the rule fires. */
  holdSeconds: holdSecondsField.default(0),
  /** How long it must stay back under before the rule resolves. */
  resolveSeconds: holdSecondsField.default(0),
  enabled: z.boolean().optional(),
});

export const alertRuleUpdateInput = z
  .object({
    name: ruleNameField.optional(),
    metric: z.enum(schema.ALERT_METRICS).optional(),
    threshold: z
      .number({ error: "The threshold must be a whole number." })
      .int("The threshold must be a whole number.")
      .optional(),
    holdSeconds: holdSecondsField.optional(),
    resolveSeconds: holdSecondsField.optional(),
    enabled: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "Send at least one field to change." });

/** The bounds depend on the metric, so they are checked against the effective metric. */
function checkThreshold(metric: AlertMetric, threshold: number) {
  if (metric === "response_ms") {
    if (threshold < 50 || threshold > 60_000) {
      throw new HttpError(400, "A response time threshold must be 50 to 60000 ms.", "validation");
    }
    return;
  }
  if (threshold < 1 || threshold > 100) {
    throw new HttpError(400, "A percent threshold must be a whole number from 1 to 100.", "validation");
  }
}

type AlertRuleRow = typeof schema.alertRules.$inferSelect;
type ApiAlertRuleRow = Omit<AlertRuleRow, "metric"> & { metric: AlertMetric };

function isApiAlertRuleRow(row: AlertRuleRow): row is ApiAlertRuleRow {
  return (schema.ALERT_METRICS as readonly string[]).includes(row.metric);
}

export type AlertRuleView = {
  id: string;
  name: string;
  metric: AlertMetric;
  threshold: number;
  holdSeconds: number;
  resolveSeconds: number;
  enabled: boolean;
  /** True while the rule is firing and has not resolved. */
  firing: boolean;
  /** When the current run of over-threshold checks began, if any. */
  breachSince: string | null;
  /** While firing: when the metric first went back under. */
  recoveredSince: string | null;
  firedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

function toRuleView(r: ApiAlertRuleRow): AlertRuleView {
  return {
    id: r.id,
    name: r.name,
    metric: r.metric,
    threshold: r.threshold,
    holdSeconds: r.holdSeconds,
    resolveSeconds: r.resolveSeconds,
    enabled: r.enabled,
    firing: r.firedAt !== null,
    breachSince: r.breachStartedAt ? r.breachStartedAt.toISOString() : null,
    recoveredSince: r.recoveredAt ? r.recoveredAt.toISOString() : null,
    firedAt: r.firedAt ? r.firedAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

async function ownedRule(userId: string, projectId: string, ruleId: string) {
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  const row = await db
    .select()
    .from(schema.alertRules)
    .where(and(eq(schema.alertRules.id, ruleId), eq(schema.alertRules.projectId, project.id)))
    .get();
  if (!row || !isApiAlertRuleRow(row)) throw notFound("Alert rule not found");
  return { project, row };
}

export async function listAlertRules(userId: string, projectId: string): Promise<AlertRuleView[]> {
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  const rows = await db
    .select()
    .from(schema.alertRules)
    .where(eq(schema.alertRules.projectId, project.id))
    .orderBy(schema.alertRules.createdAt);
  return rows.filter(isApiAlertRuleRow).map(toRuleView);
}

export async function createAlertRule(userId: string, projectId: string, raw: unknown): Promise<AlertRuleView> {
  const input = alertRuleInput.parse(raw);
  checkThreshold(input.metric, input.threshold);
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  const id = newId();
  const now = new Date();
  await withLockRetry(() =>
    db.transaction(async (tx) => {
      await assertCleanupAllowsWork(tx, userId, project.id);
      const count = await tx
        .select({ n: sql<number>`count(*)` })
        .from(schema.alertRules)
        .where(eq(schema.alertRules.projectId, project.id))
        .get();
      if ((count?.n ?? 0) >= MAX_ALERT_RULES_PER_PROJECT) {
        throw new HttpError(409, `A project can have up to ${MAX_ALERT_RULES_PER_PROJECT} alert rules. Delete one first.`, "limit");
      }
      await tx.insert(schema.alertRules).values({
        id,
        projectId: project.id,
        name: input.name,
        metric: input.metric,
        threshold: input.threshold,
        // The older minute-based rule fields are required by the shared table;
        // these API rules use holdSeconds/resolveSeconds as their sole source.
        comparison: "above",
        durationMinutes: 0,
        holdSeconds: input.holdSeconds,
        resolveSeconds: input.resolveSeconds,
        enabled: input.enabled ?? true,
        createdAt: now,
        updatedAt: now,
      });
    })
  );
  await audit(userId, "alert_rule.create", project.id, { name: input.name, metric: input.metric });
  return toRuleView((await ownedRule(userId, projectId, id)).row);
}

export async function updateAlertRule(
  userId: string,
  projectId: string,
  ruleId: string,
  raw: unknown
): Promise<AlertRuleView> {
  const input = alertRuleUpdateInput.parse(raw);
  const { project, row } = await ownedRule(userId, projectId, ruleId);
  const metric = input.metric ?? row.metric;
  const threshold = input.threshold ?? row.threshold;
  checkThreshold(metric, threshold);
  const set: Partial<typeof schema.alertRules.$inferInsert> = { updatedAt: new Date() };
  if (input.name !== undefined) set.name = input.name;
  if (input.metric !== undefined) set.metric = input.metric;
  if (input.threshold !== undefined) set.threshold = input.threshold;
  if (input.holdSeconds !== undefined) set.holdSeconds = input.holdSeconds;
  if (input.resolveSeconds !== undefined) set.resolveSeconds = input.resolveSeconds;
  if (input.enabled !== undefined) set.enabled = input.enabled;
  // A disabled rule is not checked, and a breach of one metric says nothing about another: start clean.
  if (input.enabled === false || metric !== row.metric) {
    Object.assign(set, { breachStartedAt: null, recoveredAt: null, firedAt: null });
  }
  const db = await getDb();
  await db
    .update(schema.alertRules)
    .set(set)
    .where(and(eq(schema.alertRules.id, row.id), eq(schema.alertRules.projectId, project.id)));
  await audit(userId, "alert_rule.update", project.id, {
    name: input.name ?? row.name,
    fields: Object.keys(input).join(", "),
  });
  return toRuleView((await ownedRule(userId, projectId, ruleId)).row);
}

export async function deleteAlertRule(userId: string, projectId: string, ruleId: string): Promise<void> {
  const { project, row } = await ownedRule(userId, projectId, ruleId);
  const db = await getDb();
  await db
    .delete(schema.alertRules)
    .where(and(eq(schema.alertRules.id, row.id), eq(schema.alertRules.projectId, project.id)));
  await audit(userId, "alert_rule.delete", project.id, { name: row.name });
}

// Destinations

/** How many destinations one account may have. */
export const MAX_DESTINATIONS_PER_USER = 20;
/** How many destinations one project may send to. */
export const MAX_ROUTES_PER_PROJECT = 10;
/** How long destination delivery records are kept. */
export const DESTINATION_DELIVERY_KEEP_MS = 30 * 86_400_000;
/** A delivery still "pending" after this long was cut off (for example by a restart). */
const DESTINATION_STALE_PENDING_MS = 10 * 60_000;

const destinationContext = (id: string) => `destination:${id}`;

export const destinationInput = z.object({
  name: z
    .string({ error: "Give the destination a name." })
    .trim()
    .min(1, "Give the destination a name.")
    .max(60, "Names are at most 60 characters."),
  kind: z.enum(schema.DESTINATION_KINDS),
  url: z.string().trim().min(1, "The URL cannot be empty.").max(500),
  enabled: z.boolean().optional(),
}).superRefine((input, ctx) => {
  if (input.kind === "email" && !mailtoRecipient(input.url)) {
    ctx.addIssue({ code: "custom", path: ["url"], message: "Use a mailto: address with one email recipient." });
  }
});

export const destinationUpdateInput = z
  .object({
    name: z.string().trim().min(1, "Give the destination a name.").max(60, "Names are at most 60 characters.").optional(),
    url: z.string().trim().min(1, "The URL cannot be empty.").max(500).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "Send at least one field to change." });

export const destinationRouteInput = z.object({
  events: z
    .array(z.enum(schema.NOTIFICATION_EVENTS))
    .min(1, "Pick at least one event group.")
    .max(schema.NOTIFICATION_EVENTS.length)
    .transform((e) => [...new Set(e)]),
});

export type DestinationView = {
  id: string;
  name: string;
  kind: DestinationKind;
  host: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

export type DestinationRouteView = { destination: DestinationView; events: NotificationEvent[] };
/** The outcome of one delivery, as the ledger records it. */
export type DestinationDeliveryView = {
  id: string;
  destinationId: string;
  projectId: string | null;
  event: string;
  status: "pending" | "success" | "failed";
  attempts: number;
  lastErrorCode: string | null;
  createdAt: string;
  finishedAt: string | null;
};

type DestinationRow = typeof schema.notificationDestinations.$inferSelect;
type DeliverySource =
  | { kind: "deployment" | "alert"; id: string }
  | { kind: "alert-rule"; id: string; title: string; detail: string };

/** Keep replay context in the existing ledger event field; transports receive the plain event name. */
const DELIVERY_SOURCE_MARKER = "::egg-source::";

function storeDeliverySource(event: string, source?: DeliverySource): string {
  return source ? `${event}${DELIVERY_SOURCE_MARKER}${JSON.stringify(source)}` : event;
}

function readDeliverySource(value: string): { event: string; source?: DeliverySource } {
  const marker = value.lastIndexOf(DELIVERY_SOURCE_MARKER);
  if (marker < 0) return { event: value };
  try {
    const raw = JSON.parse(value.slice(marker + DELIVERY_SOURCE_MARKER.length)) as Partial<DeliverySource>;
    if ((raw.kind === "deployment" || raw.kind === "alert") && typeof raw.id === "string" && raw.id.length > 0) {
      return { event: value.slice(0, marker), source: { kind: raw.kind, id: raw.id } };
    }
    if (
      raw.kind === "alert-rule" &&
      typeof raw.id === "string" && raw.id.length > 0 &&
      typeof raw.title === "string" && typeof raw.detail === "string"
    ) {
      return {
        event: value.slice(0, marker),
        source: { kind: raw.kind, id: raw.id, title: raw.title, detail: raw.detail },
      };
    }
  } catch {
    // Older or malformed event values remain readable as ordinary event names.
  }
  return { event: value };
}

function parseRouteEvents(raw: string): NotificationEvent[] {
  try {
    const events = JSON.parse(raw) as unknown;
    if (Array.isArray(events)) {
      return events.filter((event): event is NotificationEvent =>
        (schema.NOTIFICATION_EVENTS as readonly unknown[]).includes(event)
      );
    }
  } catch {
    // Malformed saved settings must not block other notification channels.
  }
  return [];
}

function hostOf(url: string): string {
  if (url.slice(0, 7).toLowerCase() === "mailto:") {
    return mailtoRecipient(url)?.split("@").at(-1)?.toLowerCase() ?? "";
  }
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/** A mail destination is one explicit mailto recipient, with no headers or recipient list. */
function mailtoRecipient(raw: string): string | null {
  if (raw.slice(0, 7).toLowerCase() !== "mailto:") return null;
  const recipient = raw.slice(7);
  if (/[\r\n]/.test(recipient) || !z.string().email().max(254).safeParse(recipient).success) return null;
  return recipient;
}

function toDestinationView(r: DestinationRow): DestinationView {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    host: r.host,
    enabled: r.enabled,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

/** Match each destination type to its endpoint; generic URLs must pass the outbound SSRF checks. */
function validatedUrl(kind: DestinationKind, raw: string): string {
  if (kind === "webhook") return parseWebhookUrl(raw).toString();
  if (kind === "email") {
    const recipient = mailtoRecipient(raw);
    if (!recipient) throw new HttpError(400, "Use a mailto: address with one email recipient.", "validation");
    return `mailto:${recipient}`;
  }
  const parsed = parseNotifyUrl(raw);
  if (parsed.kind !== kind) {
    throw new HttpError(
      400,
      kind === "discord" ? "Use a Discord incoming webhook URL." : "Use a Slack incoming webhook URL.",
      "validation"
    );
  }
  return parsed.url;
}

async function ownedDestination(userId: string, destinationId: string): Promise<DestinationRow> {
  const db = await getDb();
  const row = await db
    .select()
    .from(schema.notificationDestinations)
    .where(
      and(
        eq(schema.notificationDestinations.id, destinationId),
        eq(schema.notificationDestinations.userId, userId)
      )
    )
    .get();
  if (!row) throw notFound("Notification destination not found");
  return row;
}

export async function listNotificationDestinations(userId: string): Promise<DestinationView[]> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(schema.notificationDestinations)
    .where(eq(schema.notificationDestinations.userId, userId))
    .orderBy(desc(schema.notificationDestinations.createdAt));
  return rows.map(toDestinationView);
}

export async function createNotificationDestination(userId: string, raw: unknown): Promise<DestinationView> {
  const input = destinationInput.parse(raw);
  const url = validatedUrl(input.kind, input.url);
  const db = await getDb();
  const id = newId();
  const now = new Date();
  await withLockRetry(() =>
    db.transaction(async (tx) => {
      await assertCleanupAllowsWork(tx, userId);
      const count = await tx
        .select({ n: sql<number>`count(*)` })
        .from(schema.notificationDestinations)
        .where(eq(schema.notificationDestinations.userId, userId))
        .get();
      if ((count?.n ?? 0) >= MAX_DESTINATIONS_PER_USER) {
        throw new HttpError(409, `An account can have up to ${MAX_DESTINATIONS_PER_USER} destinations. Delete one first.`, "limit");
      }
      await tx.insert(schema.notificationDestinations).values({
        id,
        userId,
        name: input.name,
        kind: input.kind,
        targetEnc: seal(JSON.stringify({ url }), destinationContext(id)),
        host: hostOf(url),
        enabled: input.enabled ?? true,
        createdAt: now,
        updatedAt: now,
      });
    })
  );
  await audit(userId, "destination.create", id, { name: input.name, kind: input.kind, host: hostOf(url) });
  return toDestinationView(await ownedDestination(userId, id));
}

export async function updateNotificationDestination(
  userId: string,
  destinationId: string,
  raw: unknown
): Promise<DestinationView> {
  const input = destinationUpdateInput.parse(raw);
  const row = await ownedDestination(userId, destinationId);
  const db = await getDb();
  const set: Partial<typeof schema.notificationDestinations.$inferInsert> = { updatedAt: new Date() };
  let url: string | null = null;
  if (input.url !== undefined) {
    url = validatedUrl(row.kind, input.url);
    set.targetEnc = seal(JSON.stringify({ url }), destinationContext(row.id));
    set.host = hostOf(url);
  }
  if (input.name !== undefined) set.name = input.name;
  if (input.enabled !== undefined) set.enabled = input.enabled;
  await db
    .update(schema.notificationDestinations)
    .set(set)
    .where(
      and(
        eq(schema.notificationDestinations.id, row.id),
        eq(schema.notificationDestinations.userId, userId)
      )
    );
  await audit(userId, "destination.update", row.id, { fields: Object.keys(input).join(", ") });
  return toDestinationView(await ownedDestination(userId, row.id));
}

export async function deleteNotificationDestination(userId: string, destinationId: string): Promise<void> {
  const row = await ownedDestination(userId, destinationId);
  const db = await getDb();
  await db
    .delete(schema.notificationDestinations)
    .where(
      and(
        eq(schema.notificationDestinations.id, row.id),
        eq(schema.notificationDestinations.userId, userId)
      )
    );
  await audit(userId, "destination.delete", row.id, { name: row.name });
}

/** Send one attempt with fake values to verify the destination. */
export async function sendTestDestination(
  userId: string,
  destinationId: string,
  fetcher: Fetcher = fetch,
  deps: DestinationSendDeps = {}
): Promise<DestinationDeliveryView> {
  const row = await ownedDestination(userId, destinationId);
  const outcome = await deliverToDestination(
    row,
    { id: null, slug: null },
    "destination.test",
    {
      title: "Test from Egg",
      detail: "If you can read this, notifications will arrive here.",
      link: appLink("/"),
    },
    fetcher,
    deps
  );
  await audit(userId, "destination.test", row.id, { result: outcome.status, code: outcome.lastErrorCode });
  return outcome;
}

// Routing

export async function listProjectNotificationDestinations(
  userId: string,
  projectId: string
): Promise<DestinationRouteView[]> {
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  const rows = await db
    .select({ route: schema.projectNotificationRoutes, destination: schema.notificationDestinations })
    .from(schema.projectNotificationRoutes)
    .innerJoin(
      schema.notificationDestinations,
      eq(schema.notificationDestinations.id, schema.projectNotificationRoutes.destinationId)
    )
    // A route a former owner added stays after a transfer; it is not the new owner's to see.
    .where(and(eq(schema.projectNotificationRoutes.projectId, project.id), eq(schema.notificationDestinations.userId, userId)))
    .orderBy(desc(schema.projectNotificationRoutes.createdAt));
  return rows.map((r) => ({
    destination: toDestinationView(r.destination),
    events: parseRouteEvents(r.route.events),
  }));
}

/** Route one destination to a project, replacing the event groups it receives. */
export async function setProjectNotificationDestination(
  userId: string,
  projectId: string,
  destinationId: string,
  raw: unknown
): Promise<DestinationRouteView> {
  const input = destinationRouteInput.parse(raw);
  const project = await getProjectForUser(userId, projectId);
  const destination = await ownedDestination(userId, destinationId);
  const db = await getDb();
  const existing = await db
    .select({ id: schema.projectNotificationRoutes.id })
    .from(schema.projectNotificationRoutes)
    .where(
      and(
        eq(schema.projectNotificationRoutes.projectId, project.id),
        eq(schema.projectNotificationRoutes.destinationId, destination.id)
      )
    )
    .get();
  if (!existing) {
    await withLockRetry(() =>
      db.transaction(async (tx) => {
        await assertCleanupAllowsWork(tx, userId, project.id);
        const count = await tx
          .select({ n: sql<number>`count(*)` })
          .from(schema.projectNotificationRoutes)
          .innerJoin(
            schema.notificationDestinations,
            eq(schema.notificationDestinations.id, schema.projectNotificationRoutes.destinationId)
          )
          .where(and(eq(schema.projectNotificationRoutes.projectId, project.id), eq(schema.notificationDestinations.userId, userId)))
          .get();
        if ((count?.n ?? 0) >= MAX_ROUTES_PER_PROJECT) {
          throw new HttpError(409, `A project can send to up to ${MAX_ROUTES_PER_PROJECT} destinations. Remove one first.`, "limit");
        }
        await tx.insert(schema.projectNotificationRoutes).values({
          id: newId(),
          projectId: project.id,
          destinationId: destination.id,
          events: JSON.stringify(input.events),
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      })
    );
  } else {
    await db
      .update(schema.projectNotificationRoutes)
      .set({ events: JSON.stringify(input.events), updatedAt: new Date() })
      .where(eq(schema.projectNotificationRoutes.id, existing.id));
  }
  await audit(userId, "destination.route", project.id, {
    name: destination.name,
    events: input.events.join(", "),
  });
  return { destination: toDestinationView(destination), events: input.events };
}

export async function removeProjectNotificationDestination(
  userId: string,
  projectId: string,
  destinationId: string
): Promise<void> {
  const project = await getProjectForUser(userId, projectId);
  await ownedDestination(userId, destinationId);
  const db = await getDb();
  const removed = await db
    .delete(schema.projectNotificationRoutes)
    .where(
      and(
        eq(schema.projectNotificationRoutes.projectId, project.id),
        eq(schema.projectNotificationRoutes.destinationId, destinationId)
      )
    )
    .returning({ id: schema.projectNotificationRoutes.id });
  if (removed.length === 0) throw notFound("This project does not send to that destination.");
  await audit(userId, "destination.unroute", project.id);
}

// Sending

export type DestinationSendDeps = {
  lookup?: Lookup;
  transport?: Transport;
  sendMail?: (settings: SmtpSettings, to: string, subject: string, text: string) => Promise<void>;
};

export const MAX_REPLAY_PER_CALL = 25;
const MAX_REPLAY_LIMIT = 50;
const REPLAY_SOURCE_MATCH_MS = 10 * 60_000;

export type ReplayDestinationEventsOptions = {
  limit?: number;
  since?: string | Date;
  fetcher?: Fetcher;
  deps?: DestinationSendDeps;
};

export type DestinationReplaySummary = {
  destinationId: string;
  replayed: number;
  skipped: number;
  failures: Array<{ deliveryId: string; errorCode: string | null }>;
};

/** The enabled destinations a project routes this event group to. */
async function routesFor(projectId: string, group: NotificationEvent): Promise<DestinationRow[]> {
  const db = await getDb();
  const rows = await db
    .select({ destination: schema.notificationDestinations, events: schema.projectNotificationRoutes.events })
    .from(schema.projectNotificationRoutes)
    .innerJoin(
      schema.notificationDestinations,
      eq(schema.notificationDestinations.id, schema.projectNotificationRoutes.destinationId)
    )
    // Only the current owner's destinations: a former owner's routes survive a transfer.
    .innerJoin(
      schema.projects,
      and(
        eq(schema.projects.id, schema.projectNotificationRoutes.projectId),
        eq(schema.projects.userId, schema.notificationDestinations.userId)
      )
    )
    .where(
      and(
        eq(schema.projectNotificationRoutes.projectId, projectId),
        eq(schema.notificationDestinations.enabled, true)
      )
    );
  return rows
    .filter((r) => parseRouteEvents(r.events).includes(group))
    .map((r) => r.destination);
}

/** The stored URL, opened only to deliver. Unreadable after an APP_SECRET rotation. */
function destinationTarget(row: DestinationRow): string {
  const parsed = JSON.parse(open(row.targetEnc, destinationContext(row.id))) as { url?: unknown };
  if (typeof parsed.url !== "string" || parsed.url.length === 0) {
    throw new Error("The destination target is unreadable.");
  }
  return parsed.url;
}

/** Deliver once and record a short error code, never the receiver's response body. Never throws. */
async function deliverToDestination(
  row: DestinationRow,
  project: { id: string | null; slug: string | null },
  event: string,
  m: Message,
  fetcher: Fetcher,
  deps: DestinationSendDeps,
  source?: DeliverySource,
  /** A failed delivery being sent again: its own row is updated, so it can only be replayed until it succeeds. */
  retry?: { id: string; attempts: number; createdAt: Date }
): Promise<DestinationDeliveryView> {
  const db = await getDb();
  const deliveryId = retry?.id ?? newId();
  const createdAt = retry?.createdAt ?? new Date();
  const attempts = (retry?.attempts ?? 0) + 1;
  const ledgerEvent = storeDeliverySource(event, source);
  if (!retry) {
    await db.insert(schema.notificationDeliveries).values({
      id: deliveryId,
      destinationId: row.id,
      projectId: project.id,
      event: ledgerEvent,
      status: "pending",
      attempts: 0,
      createdAt,
    });
  }
  let status: "success" | "failed" = "failed";
  let lastError: string | null = null;
  try {
    const url = destinationTarget(row);
    if (row.kind === "email") {
      const recipient = mailtoRecipient(url);
      if (!recipient) throw new Error("The email destination is unreadable.");
      const settings = await getSmtpSettings();
      if (!settings) throw new SmtpSendError("smtp_not_configured");
      await (deps.sendMail ?? sendSmtpMail)(settings, recipient, m.title, `${m.title}\n${m.detail}\n${m.link}`);
    } else if (row.kind === "webhook") {
      // Generic receivers use the SSRF-checked transport; use a webhook destination when signatures are needed.
      await safePost(
        new URL(url),
        {
          "Content-Type": "application/json",
          "User-Agent": "Egg-Destinations/1",
          "X-Egg-Event": event,
        },
        JSON.stringify({
          event,
          project: project.id && project.slug ? { id: project.id, slug: project.slug } : null,
          title: m.title,
          detail: m.detail,
          link: m.link,
          time: new Date().toISOString(),
        }),
        { lookup: deps.lookup, transport: deps.transport }
      );
    } else {
      await post(url, row.kind, m, fetcher);
    }
    status = "success";
  } catch (err) {
    lastError = err instanceof WebhookSendError
      ? err.code
      : err instanceof SmtpSendError
        ? err.code
        : err instanceof HttpError
          ? "notify_failed"
          : "internal";
    console.warn("destination delivery failed", err instanceof Error ? err.message : err);
  }
  const finishedAt = new Date();
  await db
    .update(schema.notificationDeliveries)
    .set({ status, attempts, lastErrorCode: lastError, finishedAt, event: ledgerEvent })
    .where(eq(schema.notificationDeliveries.id, deliveryId));
  return {
    id: deliveryId,
    destinationId: row.id,
    projectId: project.id,
    event: ledgerEvent,
    status,
    attempts,
    lastErrorCode: lastError,
    createdAt: createdAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
  };
}

/** Deliver to routed destinations and record each result; failures never affect alerts or deployments. */
export async function notifyDestinations(
  project: { id: string; slug: string },
  group: NotificationEvent,
  event: string,
  m: Message,
  fetcher: Fetcher = fetch,
  deps: DestinationSendDeps = {},
  source?: DeliverySource
): Promise<void> {
  try {
    const targets = await routesFor(project.id, group);
    // The owner's own email choice for this kind goes out on the same occasions, and never fails the rest.
    await Promise.all([
      ...targets.map((row) => deliverToDestination(row, project, event, m, fetcher, deps, source)),
      sendEventEmailsForProject(project.id, group, m),
    ]);
  } catch (err) {
    console.warn("destination delivery failed", err instanceof Error ? err.message : err);
  }
}

async function replayMessageForDelivery(
  delivery: typeof schema.notificationDeliveries.$inferSelect
): Promise<{ event: string; project: typeof schema.projects.$inferSelect; message: Message; source?: DeliverySource } | null> {
  if (!delivery.projectId) return null;
  const { event, source } = readDeliverySource(delivery.event);
  const db = await getDb();
  const project = await db.select().from(schema.projects).where(eq(schema.projects.id, delivery.projectId)).get();
  if (!project) return null;

  if (event === "alert.rule" || event === "alert.rule.resolved") {
    if (!source || source.kind !== "alert-rule") return null;
    const rule = await db
      .select({ id: schema.alertRules.id })
      .from(schema.alertRules)
      .where(and(eq(schema.alertRules.id, source.id), eq(schema.alertRules.projectId, project.id)))
      .get();
    if (!rule) return null;
    return {
      event,
      project,
      message: { title: source.title, detail: source.detail, link: appLink(`/projects/${project.slug}`) },
      source,
    };
  }

  if (event === "deployment.succeeded" || event === "deployment.failed") {
    const state = event === "deployment.succeeded" ? "ready" : "error";
    let dep: typeof schema.deployments.$inferSelect | undefined;
    if (source) {
      if (source.kind !== "deployment") return null;
      dep = await db
        .select()
        .from(schema.deployments)
        .where(
          and(
            eq(schema.deployments.id, source.id),
            eq(schema.deployments.projectId, project.id),
            eq(schema.deployments.state, state)
          )
        )
        .get();
    } else {
      const sourceCutoff = new Date(delivery.createdAt.getTime() - REPLAY_SOURCE_MATCH_MS);
      const candidates = await db
        .select()
        .from(schema.deployments)
        .where(
          and(
            eq(schema.deployments.projectId, project.id),
            eq(schema.deployments.state, state),
            gte(schema.deployments.finishedAt, sourceCutoff),
            lte(schema.deployments.finishedAt, delivery.createdAt)
          )
        )
        .orderBy(desc(schema.deployments.finishedAt))
        .limit(10);
      const eventRows = await db
        .select({ message: schema.alertEvents.message })
        .from(schema.alertEvents)
        .where(
          and(
            eq(schema.alertEvents.projectId, project.id),
            eq(schema.alertEvents.type, "deploy"),
            gte(schema.alertEvents.firedAt, sourceCutoff),
            lte(schema.alertEvents.firedAt, delivery.createdAt)
          )
        )
        .orderBy(desc(schema.alertEvents.firedAt))
        .limit(10);
      dep = candidates.find((candidate) => {
        const rendered = deploymentNotificationMessage(project, candidate);
        const storedMessage = `${rendered.title}. ${rendered.detail}`.slice(0, 400);
        return eventRows.some((eventRow) => eventRow.message === storedMessage);
      });
    }
    if (!dep || !dep.finishedAt || dep.finishedAt.getTime() > delivery.createdAt.getTime()) return null;
    return {
      event,
      project,
      message: deploymentNotificationMessage(project, dep),
      source: { kind: "deployment", id: dep.id },
    };
  }

  if (event === "deployment.regressed") {
    if (source?.kind !== "alert") return null;
    const regression = await db
      .select({ message: schema.alertEvents.message })
      .from(schema.alertEvents)
      .where(and(eq(schema.alertEvents.id, source.id), eq(schema.alertEvents.projectId, project.id)))
      .get();
    if (!regression) return null;
    const message = { title: `${project.name} changed after a deploy`, detail: regression.message, link: appLink(`/projects/${project.slug}`) };
    return { event, project, message, source };
  }

  const alertMatch = /^alert\.(down|disk|memory|cpu|job)(\.resolved)?$/.exec(event);
  if (!alertMatch) return null;
  const type = alertMatch[1] as BuiltInAlert;
  const phase = alertMatch[2] ? "resolve" : "fire";
  let alert: typeof schema.alertEvents.$inferSelect | undefined;
  if (source) {
    if (source.kind !== "alert") return null;
    alert = await db
      .select()
      .from(schema.alertEvents)
      .where(and(eq(schema.alertEvents.id, source.id), eq(schema.alertEvents.projectId, project.id)))
      .get();
    if (!alert || alert.type !== type) return null;
  } else {
    const sourceCutoff = new Date(delivery.createdAt.getTime() - REPLAY_SOURCE_MATCH_MS);
    const timestamp = phase === "resolve" ? schema.alertEvents.resolvedAt : schema.alertEvents.firedAt;
    alert = await db
      .select()
      .from(schema.alertEvents)
      .where(
        and(
          eq(schema.alertEvents.projectId, project.id),
          eq(schema.alertEvents.type, type),
          gte(timestamp, sourceCutoff),
          lte(timestamp, delivery.createdAt)
        )
      )
      .orderBy(desc(timestamp))
      .limit(1)
      .get();
  }
  if (!alert) return null;
  if (phase === "resolve" && (!alert.resolvedAt || alert.resolvedAt.getTime() > delivery.createdAt.getTime())) return null;
  if (phase === "fire" && alert.firedAt.getTime() > delivery.createdAt.getTime()) return null;

  const message: Message = type === "job"
    ? {
        title: `${project.name}: scheduled job failed`,
        detail: alert.message,
        link: appLink(`/projects/${project.slug}`),
      }
    : {
        title: titleFor(project, type, phase),
        detail: phase === "fire" ? alert.message : `Recovered. The alert began with: ${alert.message}`,
        link: appLink(`/projects/${project.slug}`),
      };
  return { event, project, message, source: { kind: "alert", id: alert.id } };
}

/** Re-send failed routed events to one destination, with a bounded number of attempts. */
export async function replayDestinationEvents(
  userId: string,
  destinationId: string,
  options: ReplayDestinationEventsOptions = {}
): Promise<DestinationReplaySummary> {
  const row = await ownedDestination(userId, destinationId);
  if (!row.enabled) throw new HttpError(409, "Enable this notification destination before replaying deliveries.", "conflict");

  const requestedLimit = options.limit ?? 10;
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(MAX_REPLAY_LIMIT, Math.trunc(requestedLimit)))
    : 10;
  let since: Date | undefined;
  if (options.since !== undefined) {
    since = options.since instanceof Date ? options.since : new Date(options.since);
    if (!Number.isFinite(since.getTime())) throw new HttpError(400, "since must be a valid ISO date.", "validation");
  }

  const db = await getDb();
  const conditions = [
    eq(schema.notificationDeliveries.destinationId, row.id),
    eq(schema.notificationDeliveries.status, "failed"),
  ];
  if (since) conditions.push(gte(schema.notificationDeliveries.createdAt, since));
  // Oldest first, so the channel reads in the order things happened. The limit counts messages sent, not rows
  // looked at: a row that cannot be rebuilt (a test send) would otherwise block the ones behind it for good.
  const deliveries = await db
    .select()
    .from(schema.notificationDeliveries)
    .where(and(...conditions))
    .orderBy(asc(schema.notificationDeliveries.createdAt), asc(schema.notificationDeliveries.id));

  const summary: DestinationReplaySummary = { destinationId: row.id, replayed: 0, skipped: 0, failures: [] };
  const fetcher = options.fetcher ?? fetch;
  const deps = options.deps ?? {};
  for (const delivery of deliveries) {
    if (summary.replayed >= Math.min(limit, MAX_REPLAY_PER_CALL)) break;
    const original = await replayMessageForDelivery(delivery);
    if (!original) {
      summary.skipped++;
      continue;
    }
    // Taken before sending, so two replays at once cannot both send it.
    const taken = await db
      .update(schema.notificationDeliveries)
      // The row keeps its age, so finishedAt says when this attempt started.
      .set({ status: "pending", finishedAt: new Date() })
      .where(and(eq(schema.notificationDeliveries.id, delivery.id), eq(schema.notificationDeliveries.status, "failed")))
      .returning({ id: schema.notificationDeliveries.id });
    if (!taken.length) {
      summary.skipped++;
      continue;
    }
    const outcome = await deliverToDestination(
      row,
      { id: original.project.id, slug: original.project.slug },
      original.event,
      { ...original.message, title: `Replay: ${original.message.title}` },
      fetcher,
      deps,
      original.source,
      delivery
    );
    summary.replayed++;
    if (outcome.status === "failed") {
      summary.failures.push({ deliveryId: outcome.id, errorCode: outcome.lastErrorCode });
    }
  }
  return summary;
}

/** Send a custom rule alert after the monitor decides its phase; never throws. */
export async function announceRuleAlert(
  project: { id: string; slug: string; name: string },
  rule: { id?: string; name: string },
  phase: "fire" | "resolve",
  detail: string,
  fetcher: Fetcher = fetch,
  deps: DestinationSendDeps = {}
): Promise<void> {
  const message: Message = {
    title: phase === "fire" ? `${project.name}: ${rule.name} fired` : `${project.name}: ${rule.name} recovered`,
    detail,
    link: appLink(`/projects/${project.slug}`),
  };
  await notifyDestinations(
    project,
    "alerts",
    phase === "fire" ? "alert.rule" : "alert.rule.resolved",
    message,
    fetcher,
    deps,
    rule.id ? { kind: "alert-rule", id: rule.id, title: message.title, detail: message.detail } : undefined
  );
}

/** Drop delivery records older than 30 days and close ones that were cut off. */
export async function pruneNotificationDeliveries(now = new Date()): Promise<void> {
  const db = await getDb();
  await db
    .delete(schema.notificationDeliveries)
    .where(
      lt(
        schema.notificationDeliveries.createdAt,
        new Date(now.getTime() - DESTINATION_DELIVERY_KEEP_MS)
      )
    );
  await db
    .update(schema.notificationDeliveries)
    .set({ status: "failed", lastErrorCode: "interrupted", finishedAt: now })
    .where(
      and(
        eq(schema.notificationDeliveries.status, "pending"),
        lt(sql`coalesce(${schema.notificationDeliveries.finishedAt}, ${schema.notificationDeliveries.createdAt})`, sql.param(new Date(now.getTime() - DESTINATION_STALE_PENDING_MS), schema.notificationDeliveries.createdAt))
      )
    );
}
