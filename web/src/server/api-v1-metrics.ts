import { and, count, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { z } from "zod";
import { isInstanceAdmin } from "@/server/admin-identity";
import { requireScope, type Principal } from "@/server/api-tokens";
import { endpoint, type Endpoint } from "@/server/api-v1-kit";
import { getDb, schema } from "@/server/db";
import { HttpError } from "@/server/http";

const DAY_MS = 24 * 60 * 60 * 1_000;

const METRICS = [
  { name: "egg_server_cpu_percent", help: "Whole-server CPU load as a percentage of available cores.", type: "gauge" },
  { name: "egg_server_memory_used_mb", help: "Whole-server memory in use, in megabytes.", type: "gauge" },
  { name: "egg_server_memory_total_mb", help: "Whole-server total memory, in megabytes.", type: "gauge" },
  { name: "egg_server_disk_used_mb", help: "Whole-server disk space in use, in megabytes.", type: "gauge" },
  { name: "egg_server_disk_total_mb", help: "Whole-server total disk space, in megabytes.", type: "gauge" },
  { name: "egg_server_up", help: "Whether the server's stored monitor status is connected (1) or down (0). Unknown status is omitted.", type: "gauge" },
  { name: "egg_projects_total", help: "Number of projects in this Egg instance.", type: "gauge" },
  { name: "egg_deployments_24h_total", help: "Number of deployments created in the last 24 hours.", type: "gauge" },
  { name: "egg_alerts_24h_total", help: "Number of alerts fired in the last 24 hours.", type: "gauge" },
] as const;

type MetricName = (typeof METRICS)[number]["name"];

type ServerMetricRow = {
  serverId: string;
  serverSlug: string;
  status: string;
  sampleId: number | null;
  cpuLoad: number | null;
  cpus: number | null;
  memUsedMb: number | null;
  memTotalMb: number | null;
  diskUsedMb: number | null;
  diskTotalMb: number | null;
};

export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/** Escape a value for a Prometheus text-format label. */
function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function numberText(value: number): string {
  return Object.is(value, -0) ? "0" : String(value);
}

function formatMetrics(servers: ServerMetricRow[], totals: { projects: number; deployments24h: number; alerts24h: number }): string {
  const series = {} as Record<MetricName, string[]>;
  for (const { name } of METRICS) series[name] = [];
  const add = (name: MetricName, labels: string, value: number) => {
    if (Number.isFinite(value)) series[name].push(`${name}${labels} ${numberText(value)}`);
  };

  for (const server of servers) {
    const labels = `{server_id="${escapeLabel(server.serverId)}",server_slug="${escapeLabel(server.serverSlug)}"}`;

    if (server.sampleId !== null) {
      if (server.cpuLoad !== null && server.cpus !== null && server.cpus > 0) {
        const cpuPercent = Math.max(0, Math.min(server.cpuLoad / server.cpus, 1)) * 100;
        add("egg_server_cpu_percent", labels, cpuPercent);
      }
      if (server.memUsedMb !== null) add("egg_server_memory_used_mb", labels, server.memUsedMb);
      if (server.memTotalMb !== null) add("egg_server_memory_total_mb", labels, server.memTotalMb);
      if (server.diskUsedMb !== null) add("egg_server_disk_used_mb", labels, server.diskUsedMb);
      if (server.diskTotalMb !== null) add("egg_server_disk_total_mb", labels, server.diskTotalMb);
    }

    if (server.status === "connected") add("egg_server_up", labels, 1);
    else if (server.status === "error" || server.status === "disconnected") add("egg_server_up", labels, 0);
  }

  add("egg_projects_total", "", totals.projects);
  add("egg_deployments_24h_total", "", totals.deployments24h);
  add("egg_alerts_24h_total", "", totals.alerts24h);

  const lines: string[] = [];
  for (const metric of METRICS) {
    lines.push(`# HELP ${metric.name} ${metric.help}`);
    lines.push(`# TYPE ${metric.name} ${metric.type}`);
    lines.push(...series[metric.name]);
  }
  return `${lines.join("\n")}\n`;
}

/** The whole instance for its administrators; anyone else gets only their own servers and totals. */
export async function apiGetPrometheusMetrics(p: Principal): Promise<string> {
  requireScope(p, "resources:read");
  if (p.projectIds?.length) {
    throw new HttpError(403, "This token is limited to selected projects, so it cannot read server metrics.", "forbidden");
  }

  const owner = (await isInstanceAdmin(p.userId)) ? null : p.userId;
  const db = await getDb();
  const now = new Date();
  const since = new Date(now.getTime() - DAY_MS);

  const ownProjects = owner ? db.select({ id: schema.projects.id }).from(schema.projects).where(eq(schema.projects.userId, owner)) : null;

  // Samples are ordered newest first, then by their increasing row id to make
  // equal timestamps deterministic. Keeping the first row per server bounds
  // the exported cardinality to one series per metric and server.
  const sampleRows = await db
    .select({
      serverId: schema.servers.id,
      serverSlug: schema.servers.nestUsername,
      status: schema.servers.status,
      sampleId: schema.usageSamples.id,
      cpuLoad: schema.usageSamples.cpuLoad,
      cpus: schema.usageSamples.cpus,
      memUsedMb: schema.usageSamples.memUsedMb,
      memTotalMb: schema.usageSamples.memTotalMb,
      diskUsedMb: schema.usageSamples.diskUsedMb,
      diskTotalMb: schema.usageSamples.diskTotalMb,
    })
    .from(schema.servers)
    .leftJoin(schema.usageSamples, eq(schema.usageSamples.serverId, schema.servers.id))
    .where(owner ? eq(schema.servers.userId, owner) : undefined)
    .orderBy(desc(schema.usageSamples.at), desc(schema.usageSamples.id));

  const latestByServer = new Map<string, ServerMetricRow>();
  for (const row of sampleRows) {
    if (latestByServer.has(row.serverId)) continue;
    latestByServer.set(row.serverId, {
      serverId: row.serverId,
      serverSlug: row.serverSlug,
      status: row.status,
      sampleId: row.sampleId,
      cpuLoad: row.cpuLoad,
      cpus: row.cpus,
      memUsedMb: row.memUsedMb,
      memTotalMb: row.memTotalMb,
      diskUsedMb: row.diskUsedMb,
      diskTotalMb: row.diskTotalMb,
    });
  }

  const [projectCount, deploymentCount, alertCount] = await Promise.all([
    db.select({ value: count() }).from(schema.projects).where(owner ? eq(schema.projects.userId, owner) : undefined).get(),
    db
      .select({ value: count() })
      .from(schema.deployments)
      .where(and(
        gte(schema.deployments.createdAt, since),
        lte(schema.deployments.createdAt, now),
        ownProjects ? inArray(schema.deployments.projectId, ownProjects) : undefined,
      ))
      .get(),
    db
      .select({ value: count() })
      .from(schema.alertEvents)
      .where(and(
        gte(schema.alertEvents.firedAt, since),
        lte(schema.alertEvents.firedAt, now),
        ownProjects ? inArray(schema.alertEvents.projectId, ownProjects) : undefined,
      ))
      .get(),
  ]);

  return formatMetrics([...latestByServer.values()], {
    projects: projectCount?.value ?? 0,
    deployments24h: deploymentCount?.value ?? 0,
    alerts24h: alertCount?.value ?? 0,
  });
}

export const PROMETHEUS_METRICS_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "get_prometheus_metrics",
    method: "GET",
    path: "/metrics",
    scope: "resources:read",
    bucket: "read",
    tag: "Resources",
    summary: "Export server metrics for Prometheus",
    description:
      "Export bounded server resource samples and 24-hour project, deployment and alert totals in Prometheus text exposition format. An instance administrator gets the whole instance; anyone else gets only their own servers and totals. Requires resources:read and a token that is not limited to selected projects. Server labels use the server id and its Nest account username; no per-project series are exported.",
    response: z.string().describe("Prometheus 0.0.4 text exposition format."),
    run: (p) => apiGetPrometheusMetrics(p),
  }),
];
