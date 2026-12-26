import { and, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { audit } from "@/server/audit";
import { prunePageviews } from "@/server/analytics";
import { getDb, schema } from "@/server/db";
import { ALERT_METRICS, type AlertMetric } from "@/server/db/schema";
import { currentLink, projectDir, serverDiscriminator, unitName } from "@/server/deploy/layout";
import { serviceStatus } from "@/server/deploy/remote";
import {
  announceRuleAlert,
  isMuted,
  openAlert,
  pruneAlertEvents,
  pruneNotificationDeliveries,
  recordRuleAlert,
  resolveAlert,
  ruleAlertPrefix,
  type DestinationSendDeps,
  type Fetcher,
} from "@/server/notify";
import { withServerSession } from "@/server/servers";
import { parseServiceStatus, type ServiceStatus } from "@/server/service-status";
import { SshError } from "@/server/ssh/connection";
import { probeSession } from "@/server/ssh/probe";
import { MONITOR_EVENTS } from "@/server/deploy/app-state";
import { invalidateStatusPage } from "@/server/status-tags";
import { withMaintenanceLease } from "@/server/maintenance-leases";
import { purgeExpiredTrash } from "@/server/project-trash";
import { runPostDeployChecks } from "@/server/deploy-regression-job";
import { evaluateRules, RULE_METRIC_LABEL as THRESHOLD_LABEL } from "@/server/alert-rules";
import { captureCrashFromStatus } from "@/server/service-status";
import { evaluateJobFailureAlerts } from "@/server/monitor-job-alerts";
import { syncServerJobRuns } from "@/server/scheduled-jobs";
import { durationText } from "@/lib/status";

/**
 * Uptime checks and usage history, run by the worker on a timer.
 *
 * One SSH session per server covers every project on it. An outage is only
 * announced after a number of failed checks in a row (two unless the project
 * says otherwise), and the recovery is announced once, so a webhook channel is
 * not spammed by one slow answer. Resource warnings fire once when a value
 * reaches its limit and once more when it drops back below.
 *
 * A project follows this pass unless it sets its own check interval; then the
 * faster runHealthPass checks it instead, so no project is checked by both.
 * An app that was stopped on purpose is not checked at all.
 */

export const FAILURES_BEFORE_DOWN = 2;
/** Regular passes in a row that cannot connect before a server's apps count as unknown. */
export const FAILURES_BEFORE_UNREACHABLE = 3;
/** How the alert about a server that cannot be reached begins, which is how it is found again. */
const UNREACHABLE_PREFIX = "Server unreachable.";
/** How long usage samples are kept. */
export const SAMPLE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** Bound parallel SSH probes so one slow container does not delay every other one. */
export const MONITOR_CONCURRENCY = 4;

/** Ignore malformed or excessive operator settings rather than flooding Nest. */
export function monitorConcurrency(raw?: string): number {
  if (!raw || !/^\d+$/.test(raw)) return MONITOR_CONCURRENCY;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 && n <= 16 ? n : MONITOR_CONCURRENCY;
}

/** Check every server once, isolating failures while bounding concurrent work. */
export async function monitorServers<T>(
  servers: readonly T[],
  check: (server: T) => Promise<void>,
  onError?: (err: unknown) => void,
  concurrency = monitorConcurrency(process.env.MONITOR_CONCURRENCY)
): Promise<void> {
  const limit = Number.isFinite(concurrency) ? Math.max(1, Math.floor(concurrency)) : 1;
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(servers.length, limit) }, async () => {
    while (next < servers.length) {
      const server = servers[next++];
      try {
        await check(server);
      } catch (err) {
        onError?.(err);
      }
    }
  }));
}

type MonitorState = "unknown" | "up" | "down";

/**
 * Share of one CPU core the service used between two samples, in percent.
 * Returns null when it cannot be worked out honestly: no earlier sample, a
 * gap too long to be meaningful, or the counter went backwards (a restart).
 */
export function cpuPercentBetween(
  prev: { at: Date; cpuNs: number | null } | undefined,
  cur: { at: Date; cpuNs: number | null },
  maxGapMs = 30 * 60_000
): number | null {
  if (!prev || prev.cpuNs === null || cur.cpuNs === null) return null;
  const elapsed = cur.at.getTime() - prev.at.getTime();
  if (elapsed <= 0 || elapsed > maxGapMs || cur.cpuNs < prev.cpuNs) return null;
  return Math.round(((cur.cpuNs - prev.cpuNs) / 1e6 / elapsed) * 1000) / 10;
}

/**
 * Running, and answering on its health path with anything below a server
 * error. With a response time limit, an answer slower than the limit counts
 * as a failed check too.
 */
export function isHealthy(s: ServiceStatus, slowMs: number | null = null): boolean {
  if (s.state !== "running") return false;
  if (s.http === null) return true; // no curl on the container: systemd's word is all we have
  if (!(s.http.code > 0 && s.http.code < 500)) return false;
  return !isSlow(s, slowMs);
}

/** Answered, but later than the limit. False when there is no limit or no timing. */
export function isSlow(s: ServiceStatus, slowMs: number | null): boolean {
  return slowMs !== null && s.http !== null && s.http.ms !== null && s.http.ms > slowMs;
}

// ------------------------------------------------------------ resource limits

export type ResourceKind = "disk" | "memory" | "cpu";

export type ResourceUsage = {
  cpuLoad: number | null;
  cpus: number | null;
  memUsedMb: number | null;
  memTotalMb: number | null;
  diskUsedMb: number | null;
  diskTotalMb: number | null;
};

export type ResourceLimits = { diskPct: number; memoryPct: number; cpuPct: number };

export type Reading = {
  kind: ResourceKind;
  /** Whole percent, rounded down so 89.9 never reads as 90. */
  percent: number;
  limit: number;
  over: boolean;
};

const share = (used: number | null, total: number | null) =>
  used !== null && total !== null && total > 0 ? (used / total) * 100 : null;

/**
 * Pure: how full each resource is, set against a project's limits. A figure
 * the probe could not read is left out, which says nothing either way.
 * CPU is the 1 minute load average as a share of the cores.
 */
export function readResources(u: ResourceUsage, limits: ResourceLimits): Reading[] {
  const raw: [ResourceKind, number | null, number][] = [
    ["disk", share(u.diskUsedMb, u.diskTotalMb), limits.diskPct],
    ["memory", share(u.memUsedMb, u.memTotalMb), limits.memoryPct],
    ["cpu", share(u.cpuLoad, u.cpus), limits.cpuPct],
  ];
  const out: Reading[] = [];
  for (const [kind, value, limit] of raw) {
    if (value === null || !Number.isFinite(value)) continue;
    out.push({ kind, percent: Math.floor(value), limit, over: value >= limit });
  }
  return out;
}

/**
 * Pure: what to do given the readings and which resources already have an
 * open alert. Fire once when a value reaches its limit, say so once when it
 * drops back below, and stay quiet in between.
 */
export function planResourceAlerts(
  readings: Reading[],
  open: ReadonlySet<ResourceKind>
): { fire: Reading[]; resolve: Reading[] } {
  return {
    fire: readings.filter((r) => r.over && !open.has(r.kind)),
    resolve: readings.filter((r) => !r.over && open.has(r.kind)),
  };
}

const RESOURCE_NAME: Record<ResourceKind, string> = {
  disk: "Disk",
  memory: "Memory",
  cpu: "CPU load",
};

export function resourceMessage(r: Reading, phase: "fire" | "resolve"): string {
  const name = RESOURCE_NAME[r.kind];
  return phase === "fire"
    ? `${name} on the server reached ${r.percent}% (your limit is ${r.limit}%).`
    : `${name} on the server is back below ${r.limit}% (now ${r.percent}%).`;
}

// ------------------------------------------------------------- alert rules

export type RuleEvaluationState = {
  breachStartedAt: Date | null;
  recoveredAt: Date | null;
  firedAt: Date | null;
};

export type RuleDecision = {
  state: RuleEvaluationState;
  action: "none" | "fire" | "resolve";
};

/**
 * Pure: the next state of an alert rule given the last one and whether the
 * metric breached its threshold this check. A `null` breach means no reading:
 * no evidence either way, so the state is left untouched and nothing is
 * announced. The metric must stay over the threshold for holdMs of
 * consecutive checks before the rule fires, and back under it for resolveMs
 * before it resolves; a dip in either direction resets that clock. While
 * firing, another breach is a no-op, so one incident notifies once.
 */
export function evaluateAlertRule(
  prev: RuleEvaluationState,
  breached: boolean | null,
  at: Date,
  holdMs: number,
  resolveMs: number
): RuleDecision {
  if (breached === null) return { state: prev, action: "none" };
  if (prev.firedAt) {
    if (breached) {
      return { state: { breachStartedAt: null, recoveredAt: null, firedAt: prev.firedAt }, action: "none" };
    }
    const start = prev.recoveredAt ?? at;
    if (at.getTime() - start.getTime() >= resolveMs) {
      return { state: { breachStartedAt: null, recoveredAt: null, firedAt: null }, action: "resolve" };
    }
    return { state: { breachStartedAt: null, recoveredAt: start, firedAt: prev.firedAt }, action: "none" };
  }
  if (breached) {
    const start = prev.breachStartedAt ?? at;
    if (at.getTime() - start.getTime() >= holdMs) {
      return { state: { breachStartedAt: null, recoveredAt: null, firedAt: at }, action: "fire" };
    }
    return { state: { breachStartedAt: start, recoveredAt: null, firedAt: null }, action: "none" };
  }
  return { state: { breachStartedAt: null, recoveredAt: null, firedAt: null }, action: "none" };
}

const RULE_METRIC_LABEL: Record<AlertMetric, string> = {
  cpu: "CPU load",
  memory: "Memory usage",
  disk: "Disk usage",
  response_ms: "Response time",
};

function isCustomAlertMetric(metric: string): metric is AlertMetric {
  return (ALERT_METRICS as readonly string[]).includes(metric);
}

const ruleValueText = (metric: AlertMetric, v: number) =>
  metric === "response_ms" ? `${Math.round(v)} ms` : `${Math.floor(v)}%`;

/**
 * This check's value for a rule metric. cpu, memory and disk are the same
 * whole-container shares the built-in resource alerts read; response_ms is how
 * long the health path took to answer. Null when the probe could not read it.
 */
export function ruleMetricValue(
  metric: AlertMetric,
  usage: ResourceUsage,
  status: ServiceStatus | null
): number | null {
  switch (metric) {
    case "cpu":
      return share(usage.cpuLoad, usage.cpus);
    case "memory":
      return share(usage.memUsedMb, usage.memTotalMb);
    case "disk":
      return share(usage.diskUsedMb, usage.diskTotalMb);
    case "response_ms":
      return status?.http?.ms ?? null;
  }
}

function ruleMessage(
  rule: { name: string; metric: AlertMetric; threshold: number },
  phase: "fire" | "resolve",
  value: number,
  holdMs: number,
  at: Date
): string {
  const label = RULE_METRIC_LABEL[rule.metric];
  const threshold = ruleValueText(rule.metric, rule.threshold);
  if (phase === "fire") {
    const held = durationText(new Date(at.getTime() - holdMs), at);
    return `${rule.name}: ${label} has been over ${threshold} for ${held} (now ${ruleValueText(rule.metric, value)}).`;
  }
  return `${rule.name}: ${label} is back under ${threshold} (now ${ruleValueText(rule.metric, value)}).`;
}

/**
 * Evaluate one project's custom alert rules against this check's readings.
 * The new state lands in the rule row before anything is announced, so a
 * repeat check can never fire twice. Mute follows the project's alert mute:
 * a muted fire is still recorded, and its recovery stays quiet too.
 */
export async function checkProjectAlertRules(
  p: typeof schema.projects.$inferSelect,
  usage: ResourceUsage,
  status: ServiceStatus | null,
  now: Date,
  fetcher: Fetcher = fetch,
  deps: DestinationSendDeps = {}
) {
  const db = await getDb();
  const rules = await db.select().from(schema.alertRules).where(eq(schema.alertRules.projectId, p.id));
  for (const rule of rules) {
    if (!isCustomAlertMetric(rule.metric)) continue;
    if (!rule.enabled) continue;
    const alertRule = { name: rule.name, metric: rule.metric, threshold: rule.threshold };
    const value = ruleMetricValue(rule.metric, usage, status);
    const breached = value === null ? null : value >= rule.threshold;
    const decision = evaluateAlertRule(
      { breachStartedAt: rule.breachStartedAt, recoveredAt: rule.recoveredAt, firedAt: rule.firedAt },
      breached,
      now,
      rule.holdSeconds * 1000,
      rule.resolveSeconds * 1000
    );
    const next = decision.state;
    const changed =
      next.breachStartedAt !== rule.breachStartedAt ||
      next.recoveredAt !== rule.recoveredAt ||
      next.firedAt !== rule.firedAt;
    if (!changed && decision.action === "none") continue;
    await db
      .update(schema.alertRules)
      .set({
        breachStartedAt: next.breachStartedAt,
        recoveredAt: next.recoveredAt,
        firedAt: next.firedAt,
        ...(decision.action === "fire" ? { mutedFire: isMuted(p, now) } : {}),
        updatedAt: now,
      })
      .where(eq(schema.alertRules.id, rule.id));
    if (decision.action === "fire" && value !== null) {
      await audit(p.userId, "alert_rule.fire", p.id, {
        name: rule.name,
        metric: rule.metric,
        value: Math.round(value),
      });
      if (!isMuted(p, now)) {
        await announceRuleAlert(p, alertRule, "fire", ruleMessage(alertRule, "fire", value, rule.holdSeconds * 1000, now), fetcher, deps);
      }
    } else if (decision.action === "resolve" && value !== null) {
      await audit(p.userId, "alert_rule.resolve", p.id, {
        name: rule.name,
        metric: rule.metric,
        value: Math.round(value),
      });
      if (!isMuted(p, now) && !rule.mutedFire) {
        await announceRuleAlert(p, alertRule, "resolve", ruleMessage(alertRule, "resolve", value, 0, now), fetcher, deps);
      }
    }
  }
}

export type Transition = {
  state: MonitorState;
  failures: number;
  /** Set only when the state flipped and someone should be told. */
  change: "down" | "up" | null;
};

/** Pure: the next monitor state given the last one and this check's result. */
export function nextMonitorState(
  prev: { state: MonitorState; failures: number },
  healthy: boolean,
  failuresBeforeDown = FAILURES_BEFORE_DOWN
): Transition {
  if (healthy) {
    return { state: "up", failures: 0, change: prev.state === "down" ? "up" : null };
  }
  const failures = prev.failures + 1;
  if (failures >= failuresBeforeDown) {
    return { state: "down", failures, change: prev.state === "down" ? null : "down" };
  }
  return { state: prev.state, failures, change: null };
}

/**
 * One sentence about why a check failed. Web apps answer on a health path; a
 * worker is down when its process does not stay up, so the words match what
 * the workload actually does.
 */
function describe(s: ServiceStatus, slowMs: number | null = null, worker = false): string {
  if (s.state !== "running") {
    if (worker) {
      if (s.state === "failed") return "The process keeps failing to start, so systemd has paused it.";
      if (s.state === "starting") return "The process keeps restarting, which usually means it crashes right after it starts.";
      if (s.state === "stopped") return "The process is stopped.";
      if (s.state === "not_deployed") return "The worker's service is not on the container any more.";
      return "The process is not running.";
    }
    return `The service is ${s.state.replace("_", " ")}.`;
  }
  if (worker) return "The process did not pass its check.";
  if (s.http && s.http.code > 0 && s.http.code < 500 && isSlow(s, slowMs)) {
    return `The health path took ${s.http.ms} ms to answer, over your limit of ${slowMs} ms.`;
  }
  if (s.http && s.http.code === 0) return "The service is running but nothing answered on its health path.";
  if (s.http) return `The health path answered HTTP ${s.http.code}.`;
  return "The service did not pass its check.";
}

type ProjectRow = typeof schema.projects.$inferSelect;

/** How often the worker looks for projects whose own check interval has passed. */
export const HEALTH_TICK_MS = 30_000;

/**
 * Projects with a live production release that are meant to be running, with nothing being deployed right now.
 * Without `due`, those on the server's schedule; with it, those whose own check interval has passed by then.
 */
async function checkable(serverId: string | null, due?: Date): Promise<ProjectRow[]> {
  const db = await getDb();
  const projects = await db
    .select()
    .from(schema.projects)
    .where(and(serverId === null ? undefined : eq(schema.projects.serverId, serverId),
      isNull(schema.projects.stoppedAt),
      due
        ? and(isNotNull(schema.projects.healthIntervalSeconds), or(
            isNull(schema.projects.healthCheckedAt),
            // Half a tick of slack, so a timer that fires a moment early does not double the interval.
            sql`${schema.projects.healthCheckedAt} + ${schema.projects.healthIntervalSeconds} * 1000 <= ${due.getTime() + HEALTH_TICK_MS / 2}`,
          ))
        : isNull(schema.projects.healthIntervalSeconds),
      sql`exists (select 1 from deployments d where d.project_id = ${schema.projects.id} and d.env = 'production' and d.is_current = 1)`,
      sql`not exists (select 1 from deployments d where d.project_id = ${schema.projects.id} and d.env = 'production' and d.state in ('queued', 'building', 'deploying'))`));
  return projects;
}

/**
 * A server that cannot be connected to says nothing about its apps, up or down. After a few passes they are
 * marked unknown, the time since the first failure is recorded as a gap in the checks, and the owner is told.
 */
async function recordUnreachable(server: typeof schema.servers.$inferSelect, now: Date) {
  const db = await getDb();
  const row = await db
    .update(schema.servers)
    .set({
      monitorFailures: sql`${schema.servers.monitorFailures} + 1`,
      unreachableSince: sql`coalesce(${schema.servers.unreachableSince}, ${sql.param(now, schema.servers.unreachableSince)})`,
    })
    .where(eq(schema.servers.id, server.id))
    .returning({ failures: schema.servers.monitorFailures, since: schema.servers.unreachableSince })
    .get();
  if (!row || row.failures !== FAILURES_BEFORE_UNREACHABLE) return;
  const since = row.since ?? now;
  const projects = await db
    .select()
    .from(schema.projects)
    .where(and(
      eq(schema.projects.serverId, server.id),
      isNull(schema.projects.stoppedAt),
      sql`exists (select 1 from deployments d where d.project_id = ${schema.projects.id} and d.env = 'production' and d.is_current = 1)`,
    ));
  for (const p of projects) {
    // An open outage is no longer known to be one. Closed without a word: "back up" would be wrong.
    await db
      .update(schema.alertEvents)
      .set({ resolvedAt: now })
      .where(and(eq(schema.alertEvents.projectId, p.id), eq(schema.alertEvents.type, "down"), isNull(schema.alertEvents.resolvedAt)));
    await db
      .update(schema.projects)
      .set({ monitorState: "unknown", monitorFailures: 0, monitorSince: since })
      .where(eq(schema.projects.id, p.id));
    await audit(p.userId, "monitor.unreachable", p.id, undefined, { level: "app" }, since);
    await invalidateStatusPage(p.statusKey);
    await openAlert(
      p,
      "down",
      `${UNREACHABLE_PREFIX} Egg could not connect to ${server.nestUsername} ${row.failures} times in a row, so it does not know whether the app is running.`,
      now,
      fetch,
      `${p.name}: server unreachable`
    );
  }
}

/** The server answered again: end the gap in its apps' checks and say so where it was announced. */
async function recordReachable(server: typeof schema.servers.$inferSelect, now: Date) {
  const db = await getDb();
  // Claimed, so the regular and the health pass do not both announce it.
  const claimed = await db
    .update(schema.servers)
    .set({ monitorFailures: 0, unreachableSince: null })
    .where(and(eq(schema.servers.id, server.id), isNotNull(schema.servers.unreachableSince)))
    .returning({ id: schema.servers.id });
  if (!claimed.length) return;
  const projects = await db.select().from(schema.projects).where(eq(schema.projects.serverId, server.id));
  for (const p of projects) {
    const last = await db
      .select({ action: schema.auditLog.action })
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.target, p.id), inArray(schema.auditLog.action, [...MONITOR_EVENTS])))
      .orderBy(desc(schema.auditLog.at), desc(schema.auditLog.id))
      .limit(1)
      .get();
    if (last?.action !== "monitor.unreachable") continue;
    await audit(p.userId, "monitor.reachable", p.id, undefined, { level: "app" }, now);
    await db.update(schema.projects).set({ monitorSince: now }).where(eq(schema.projects.id, p.id));
    await invalidateStatusPage(p.statusKey);
    const open = await db
      .select({ message: schema.alertEvents.message })
      .from(schema.alertEvents)
      .where(and(eq(schema.alertEvents.projectId, p.id), eq(schema.alertEvents.type, "down"), isNull(schema.alertEvents.resolvedAt)));
    if (!open.some((event) => event.message.startsWith(UNREACHABLE_PREFIX))) continue;
    await resolveAlert(p, "down", `Egg can reach ${server.nestUsername} again. Checks of this app have resumed.`, now, fetch, `${p.name}: server reachable again`);
  }
}

async function checkServer(
  server: typeof schema.servers.$inferSelect,
  now: Date,
  onError?: (err: unknown) => void,
  /** The projects of a health pass. Without it this is the regular pass, which also records the server's usage. */
  due?: ProjectRow[]
) {
  const db = await getDb();
  const projects = due ?? await checkable(server.id);

  const reading = withServerSession(server, async (s) => {
    const probe = await probeSession(s);
    const results = new Map<string, ServiceStatus>();
    // Batch eight app probes per channel; run at most two batches per server.
    const batches: ProjectRow[][] = [];
    for (let i = 0; i < projects.length; i += 8) batches.push(projects.slice(i, i + 8));
    await monitorServers(batches, async (batch) => {
      const script = batch.map((p, i) => `printf '\\nEGG_STATUS_${i}\\n'\n` +
        serviceStatus({
          unit: unitName(p.slug, undefined, serverDiscriminator(server.id)),
          port: p.workloadKind === "worker" ? null : p.port,
          path: p.healthPath,
          requestTimeoutSeconds: p.healthTimeoutSeconds,
          currentLink: currentLink(probe.home, p.slug),
          releaseRoot: `${projectDir(probe.home, p.slug)}/releases`,
        })).join("\n");
      const timeoutMs = batch.reduce((ms, p) => ms + (17 + p.healthTimeoutSeconds) * 1000, 0);
      const r = await s.script(script, { timeoutMs, maxOutputBytes: 64 * 1024 * batch.length });
      if (r.code !== 0) return;
      const parts = r.stdout.split(/\nEGG_STATUS_(\d+)\n/);
      for (let i = 1; i < parts.length; i += 2) {
        const p = batch[Number(parts[i])];
        if (p) results.set(p.id, parseServiceStatus(parts[i + 1], now));
      }
    }, onError, 2);
    // Only the regular pass: job history does not have to be fresher than that.
    if (!due) await syncServerJobRuns(s, server.id, onError);
    return { probe, results };
  });
  const { probe, results } = await reading.catch(async (error) => {
    // Only the regular pass counts, so projects with short check intervals do not shorten the wait.
    if (!due && error instanceof SshError) await recordUnreachable(server, now);
    throw error;
  });
  if (server.unreachableSince) await recordReachable(server, now);
  else if (server.monitorFailures > 0) await db.update(schema.servers).set({ monitorFailures: 0 }).where(eq(schema.servers.id, server.id));

  if (!due) await db.insert(schema.usageSamples).values({
    serverId: server.id,
    at: now,
    cpuLoad: probe.load1,
    cpus: probe.cpus,
    memUsedMb: probe.memUsedMb,
    memTotalMb: probe.memTotalMb,
    diskUsedMb: probe.diskUsedMb,
    diskTotalMb: probe.diskTotalMb,
  });

  const usage: ResourceUsage = {
    cpuLoad: probe.load1,
    cpus: probe.cpus,
    memUsedMb: probe.memUsedMb,
    memTotalMb: probe.memTotalMb,
    diskUsedMb: probe.diskUsedMb,
    diskTotalMb: probe.diskTotalMb,
  };

  for (const p of projects) {
    // Stopped (or deleted) while this check was running: what it read is not an outage.
    const live = await db.select({ stoppedAt: schema.projects.stoppedAt }).from(schema.projects).where(eq(schema.projects.id, p.id)).get();
    if (!live || live.stoppedAt) continue;
    await checkResources(p, usage, now);
    const status = results.get(p.id);
    await checkProjectAlertRules(p, usage, status ?? null, now);
    if (!status) {
      await evaluateRules(p.id, { cpuPercent: null, memMb: null, healthMs: null }, now);
      continue;
    }

    let deploymentId: string | null = null;
    if (status.releaseId) {
      const matches = await db
        .select({ id: schema.deployments.id })
        .from(schema.deployments)
        .where(and(
          eq(schema.deployments.projectId, p.id),
          eq(schema.deployments.releaseId, status.releaseId),
          eq(schema.deployments.env, "production"),
          eq(schema.deployments.isCurrent, true),
        ))
        .limit(2);
      // Rollbacks can reuse a release UUID; attribute only one unambiguous current production row.
      if (matches.length === 1) deploymentId = matches[0].id;
    }

    const prev = await db
      .select({ at: schema.projectSamples.at, cpuNs: schema.projectSamples.cpuNs })
      .from(schema.projectSamples)
      .where(and(
        eq(schema.projectSamples.projectId, p.id),
        deploymentId ? eq(schema.projectSamples.deploymentId, deploymentId) : isNull(schema.projectSamples.deploymentId),
      ))
      .orderBy(desc(schema.projectSamples.at))
      .limit(1)
      .get();
    const reading = {
      cpuPercent: cpuPercentBetween(prev, { at: now, cpuNs: status.cpuNs }),
      memMb: status.state === "running" ? status.memoryMb : null,
      healthMs: status.http?.ms ?? null,
    };
    await db.insert(schema.projectSamples).values({
      projectId: p.id,
      deploymentId,
      at: now,
      memMb: reading.memMb,
      cpuNs: status.cpuNs,
      cpuPercent: reading.cpuPercent,
      restarts: status.restarts,
      exitCode: status.lastExit?.code ?? status.exitCode,
      exitReason: status.lastExit?.reason ?? (status.result === "success" ? null : status.result),
      healthMs: reading.healthMs,
      healthOk: isHealthy(status, null),
    });
    await announceThresholdRules(p, await evaluateRules(p.id, reading, now), now);
    if (status.result !== p.lastExitResult) {
      await db.update(schema.projects).set({ lastExitResult: status.result }).where(eq(schema.projects.id, p.id));
    }
    if (status.state === "failed" || status.lastExit !== null || status.exitSignal !== null) {
      try {
        await captureCrashFromStatus(p, status);
      } catch (error) {
        onError?.(error);
      }
    }
    const next = nextMonitorState(
      { state: p.monitorState, failures: p.monitorFailures },
      isHealthy(status, p.alertSlowMs),
      p.alertFailures
    );
    // A healthy app reads the same as last time, and each write holds SQLite's write lock.
    if (next.state !== p.monitorState || next.failures !== p.monitorFailures) {
      await db
        .update(schema.projects)
        .set({
          monitorState: next.state,
          monitorFailures: next.failures,
          ...(next.change ? { monitorSince: now } : {}),
        })
        .where(eq(schema.projects.id, p.id));
    }
    // The public status page keeps its data for 60 seconds; a change of state should not wait.
    if (next.change || next.state !== p.monitorState) await invalidateStatusPage(p.statusKey);
    if (next.change) {
      const worker = p.workloadKind === "worker";
      const detail =
        next.change === "down" ? describe(status, p.alertSlowMs, worker) : worker ? "The worker is running again." : "It is answering again.";
      await audit(p.userId, next.change === "down" ? "monitor.down" : "monitor.up", p.id, { detail });
      if (next.change === "down") await openAlert(p, "down", detail, now);
      else await resolveAlert(p, "down", detail, now);
    }
  }
}

/**
 * Tell the owner about the Settings threshold rules that just fired, and about the announced ones that are fine
 * again. The open history entry says which were announced, so a rule that lost its reading in between still resolves.
 */
async function announceThresholdRules(p: ProjectRow, result: { fired: string[] }, now: Date) {
  const db = await getDb();
  const open = await db
    .select({ id: schema.alertEvents.id })
    .from(schema.alertEvents)
    .where(and(eq(schema.alertEvents.projectId, p.id), eq(schema.alertEvents.type, "rule"), isNull(schema.alertEvents.resolvedAt)));
  if (!result.fired.length && !open.length) return;
  const rules = await db.select().from(schema.alertRules).where(eq(schema.alertRules.projectId, p.id));
  for (const rule of rules) {
    const announced = open.some((event) => event.id.startsWith(ruleAlertPrefix(rule.id)));
    const phase = result.fired.includes(rule.id) && !announced ? "fire" : announced && rule.status === "ok" ? "resolve" : null;
    if (!phase) continue;
    const label = THRESHOLD_LABEL[rule.metric];
    const value = rule.lastValue === null ? "" : ` (now ${Math.round(rule.lastValue)})`;
    const detail = phase === "fire"
      ? `${label} is ${rule.comparison} ${rule.threshold}${value}.`
      : `${label} is no longer ${rule.comparison} ${rule.threshold}${value}.`;
    await recordRuleAlert(p, { id: rule.id, name: label }, phase, detail, now);
  }
}

/** Compare the server's usage with one project's limits and fire or clear alerts. */
async function checkResources(p: ProjectRow, usage: ResourceUsage, now: Date) {
  const db = await getDb();
  const readings = readResources(usage, {
    diskPct: p.alertDiskPct,
    memoryPct: p.alertMemPct,
    cpuPct: p.alertCpuPct,
  });
  const openRows = await db
    .select({ type: schema.alertEvents.type })
    .from(schema.alertEvents)
    .where(
      and(
        eq(schema.alertEvents.projectId, p.id),
        inArray(schema.alertEvents.type, ["disk", "memory", "cpu"]),
        isNull(schema.alertEvents.resolvedAt)
      )
    );
  const open = new Set(openRows.map((r) => r.type as ResourceKind));
  const plan = planResourceAlerts(readings, open);
  for (const r of plan.fire) await openAlert(p, r.kind, resourceMessage(r, "fire"), now);
  for (const r of plan.resolve) await resolveAlert(p, r.kind, resourceMessage(r, "resolve"), now);
}

/** Check every connected server once. A server that cannot be reached is counted, and announced after a few. */
export async function runMonitorPass(onError?: (err: unknown) => void, now?: Date) {
  await withMaintenanceLease("monitor", () => runOwnedMonitorPass(onError, now));
}

/** Check the projects whose own interval has passed. Returns how many were due. */
export async function runHealthPass(onError?: (err: unknown) => void, now = new Date()): Promise<number> {
  // Nothing due is the usual answer, and finding that out should not take the write lock twice for a lease.
  if ((await checkable(null, now)).length === 0) return 0;
  return (await withMaintenanceLease("health-checks", () => runOwnedHealthPass(onError, now))) ?? 0;
}

async function runOwnedHealthPass(onError: ((err: unknown) => void) | undefined, now: Date): Promise<number> {
  const due = await checkable(null, now);
  if (due.length === 0) return 0;
  const db = await getDb();
  const servers = await db
    .select()
    .from(schema.servers)
    .where(and(eq(schema.servers.status, "connected"), inArray(schema.servers.id, [...new Set(due.map((p) => p.serverId))])));
  const reachable = new Set(servers.map((s) => s.id));
  const checking = due.filter((p) => reachable.has(p.serverId));
  if (checking.length === 0) return 0;
  // Written before the checks, so a server that does not answer is also only asked once per interval.
  await db.update(schema.projects).set({ healthCheckedAt: now }).where(inArray(schema.projects.id, checking.map((p) => p.id)));
  await monitorServers(servers, (server) => checkServer(server, now, onError, checking.filter((p) => p.serverId === server.id)), onError);
  return checking.length;
}

async function runOwnedMonitorPass(onError?: (err: unknown) => void, now?: Date) {
  const db = await getDb();
  const servers = await db
    .select()
    .from(schema.servers)
    // "error" is what a failed connection test leaves behind. Still checked, so the recovery is noticed.
    .where(or(eq(schema.servers.status, "connected"), and(eq(schema.servers.status, "error"), isNotNull(schema.servers.hostKeyFingerprint))));
  // Capture each server's check time as it starts, rather than assigning the
  // beginning of a long monitoring pass to every later sample.
  await monitorServers(servers, (server) => checkServer(server, now ?? new Date(), onError), onError);
  const passFinishedAt = now ?? new Date();
  try {
    await evaluateJobFailureAlerts(passFinishedAt);
  } catch (err) {
    onError?.(err);
  }
  const cutoff = new Date(passFinishedAt.getTime() - SAMPLE_KEEP_MS);
  // Naming the parents makes each delete a seek on (parent, at); `at` alone reads every sample.
  await db.delete(schema.usageSamples).where(and(
    inArray(schema.usageSamples.serverId, db.select({ id: schema.servers.id }).from(schema.servers)),
    lt(schema.usageSamples.at, cutoff)
  ));
  await db.delete(schema.projectSamples).where(and(
    inArray(schema.projectSamples.projectId, db.select({ id: schema.projects.id }).from(schema.projects)),
    lt(schema.projectSamples.at, cutoff)
  ));
  await prunePageviews(passFinishedAt);
  await pruneAlertEvents(passFinishedAt);
  // Retain main's regression checks and deleted-project cleanup alongside the new notification and job-alert pruning.
  await runPostDeployChecks(passFinishedAt);
  await purgeExpiredTrash(passFinishedAt);
  await pruneNotificationDeliveries(passFinishedAt);
  const { reconcileClosedPreviews } = await import("@/server/github/pulls");
  await reconcileClosedPreviews();
}
