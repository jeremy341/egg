import { sql } from "drizzle-orm";
import { DEPLOY_STATES } from "@/server/db/schema";
import { getDb, type Db } from "@/server/db";

type StatusCount = { status: string; count: number };

export type MetricsSnapshot = {
  usersTotal?: number;
  serversByStatus?: StatusCount[];
  projectsTotal?: number;
  deploymentsByStatus?: StatusCount[];
  queuedOldestAgeSeconds?: number;
  workerLastHeartbeatAgeSeconds?: number;
  sessionsActive?: number;
  databaseSizeBytes?: number;
  scrapeErrorsTotal: number;
};

type Row = Record<string, unknown>;

const SERVER_STATUSES = ["connected", "disconnected", "error", "pending"] as const;

const HELP = {
  egg_users_total: "Number of users in this Egg instance.",
  egg_servers_total: "Number of configured deploy target servers by status.",
  egg_projects_total: "Number of projects in this Egg instance.",
  egg_deployments_total: "Number of deployments in this Egg instance by status.",
  egg_deployments_queued_oldest_age_seconds: "Age in seconds of the oldest queued deployment, or zero when none are queued.",
  egg_worker_last_heartbeat_age_seconds: "Age in seconds of the newest running job lease renewal; derived from jobs.locked_at and omitted when no job is running.",
  egg_sessions_active: "Number of sessions whose expiry time is in the future.",
  egg_database_size_bytes: "SQLite database size in bytes, from PRAGMA page_count multiplied by PRAGMA page_size.",
  egg_scrape_errors_total: "Number of metrics collection query errors since this process started.",
} as const;

let scrapeErrorsTotal = 0;

function finiteNumber(value: unknown): number | undefined {
  if (typeof value !== "number" && typeof value !== "bigint" && typeof value !== "string") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function timestampMs(value: unknown): number | undefined {
  if (value instanceof Date) return value.getTime();
  const numeric = finiteNumber(value);
  if (numeric !== undefined) return numeric;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

async function attempt<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch {
    scrapeErrorsTotal += 1;
    return undefined;
  }
}

async function collectFromDb(db: Db, now: Date): Promise<MetricsSnapshot> {
  const [totals, servers, deployments, worker, pageCount, pageSize] = await Promise.all([
    attempt(() => db.get(sql`
      SELECT
        (SELECT COUNT(*) FROM users) AS users_total,
        (SELECT COUNT(*) FROM projects) AS projects_total,
        (SELECT COUNT(*) FROM sessions WHERE expires_at > ${now.getTime()}) AS sessions_active
    `) as Promise<Row | undefined>),
    attempt(() => db.all(sql`SELECT status, COUNT(*) AS count FROM servers GROUP BY status ORDER BY status`) as Promise<Row[]>),
    attempt(() => db.all(sql`
      SELECT
        state AS status,
        COUNT(*) AS count,
        MIN(CASE WHEN state = 'queued' THEN created_at END) AS queued_oldest_created_at
      FROM deployments
      GROUP BY state
      ORDER BY state
    `) as Promise<Row[]>),
    attempt(() => db.get(sql`SELECT MAX(locked_at) AS latest_lock_at FROM jobs WHERE state = 'running'`) as Promise<Row | undefined>),
    attempt(() => db.get(sql.raw("PRAGMA page_count")) as Promise<Row | undefined>),
    attempt(() => db.get(sql.raw("PRAGMA page_size")) as Promise<Row | undefined>),
  ]);

  const snapshot: MetricsSnapshot = { scrapeErrorsTotal };
  if (totals) {
    const usersTotal = finiteNumber(totals.users_total);
    const projectsTotal = finiteNumber(totals.projects_total);
    const sessionsActive = finiteNumber(totals.sessions_active);
    if (usersTotal !== undefined) snapshot.usersTotal = usersTotal;
    if (projectsTotal !== undefined) snapshot.projectsTotal = projectsTotal;
    if (sessionsActive !== undefined) snapshot.sessionsActive = sessionsActive;
  }

  if (servers) {
    snapshot.serversByStatus = servers.flatMap((row) => {
      const count = finiteNumber(row.count);
      return typeof row.status === "string" && count !== undefined ? [{ status: row.status, count }] : [];
    });
  }

  if (deployments) {
    snapshot.deploymentsByStatus = deployments.flatMap((row) => {
      const count = finiteNumber(row.count);
      return typeof row.status === "string" && count !== undefined ? [{ status: row.status, count }] : [];
    });
    const queued = deployments.find((row) => row.status === "queued");
    const oldestQueuedAt = timestampMs(queued?.queued_oldest_created_at);
    snapshot.queuedOldestAgeSeconds = oldestQueuedAt === undefined
      ? 0
      : Math.max(0, (now.getTime() - oldestQueuedAt) / 1_000);
  }

  const latestLockAt = timestampMs(worker?.latest_lock_at);
  if (latestLockAt !== undefined) {
    snapshot.workerLastHeartbeatAgeSeconds = Math.max(0, (now.getTime() - latestLockAt) / 1_000);
  }

  const pages = finiteNumber(pageCount?.page_count ?? (pageCount ? Object.values(pageCount)[0] : undefined));
  const bytesPerPage = finiteNumber(pageSize?.page_size ?? (pageSize ? Object.values(pageSize)[0] : undefined));
  if (pages !== undefined && bytesPerPage !== undefined) snapshot.databaseSizeBytes = pages * bytesPerPage;

  snapshot.scrapeErrorsTotal = scrapeErrorsTotal;
  return snapshot;
}

/** Read a bounded set of aggregate database facts for one scrape. Each query is isolated so one failure omits only its metrics. */
export async function collectMetrics(now = new Date()): Promise<MetricsSnapshot> {
  let db: Db;
  try {
    db = await getDb();
  } catch {
    scrapeErrorsTotal += 1;
    return { scrapeErrorsTotal };
  }
  return collectFromDb(db, now);
}

function numberText(value: number): string {
  return Object.is(value, -0) ? "0" : String(value);
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, "\\\"");
}

function family(name: string, type: "gauge" | "counter", help: string, samples: string[]): string[] {
  return [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...samples];
}

function statusSamples(name: string, values: StatusCount[], knownStatuses?: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const { status, count } of values) counts.set(status, (counts.get(status) ?? 0) + count);
  for (const status of knownStatuses ?? []) if (!counts.has(status)) counts.set(status, 0);
  return [...counts]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([status, count]) => `${name}{status="${escapeLabelValue(status)}"} ${numberText(count)}`);
}

/** Pure renderer for Prometheus 0.0.4 exposition text. Missing snapshot fields omit that metric family. */
export function renderMetrics(snapshot: MetricsSnapshot): string {
  const lines: string[] = [];
  const scalar = (name: keyof typeof HELP, value: number | undefined, type: "gauge" | "counter" = "gauge") => {
    if (value !== undefined && Number.isFinite(value)) {
      lines.push(...family(name, type, HELP[name], [`${name} ${numberText(value)}`]));
    }
  };

  scalar("egg_users_total", snapshot.usersTotal);
  if (snapshot.serversByStatus !== undefined) {
    lines.push(...family("egg_servers_total", "gauge", HELP.egg_servers_total, statusSamples("egg_servers_total", snapshot.serversByStatus, SERVER_STATUSES)));
  }
  scalar("egg_projects_total", snapshot.projectsTotal);
  if (snapshot.deploymentsByStatus !== undefined) {
    lines.push(...family("egg_deployments_total", "gauge", HELP.egg_deployments_total, statusSamples("egg_deployments_total", snapshot.deploymentsByStatus, DEPLOY_STATES)));
  }
  scalar("egg_deployments_queued_oldest_age_seconds", snapshot.queuedOldestAgeSeconds);
  scalar("egg_worker_last_heartbeat_age_seconds", snapshot.workerLastHeartbeatAgeSeconds);
  scalar("egg_sessions_active", snapshot.sessionsActive);
  scalar("egg_database_size_bytes", snapshot.databaseSizeBytes);
  scalar("egg_scrape_errors_total", snapshot.scrapeErrorsTotal, "counter");

  return `${lines.join("\n")}\n`;
}
