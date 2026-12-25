import { and, asc, avg, count, eq, gte, inArray, lte, max } from "drizzle-orm";
import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { endpoint, type Endpoint } from "@/server/api-v1-kit";
import { getDb, schema } from "@/server/db";
import { DEPLOY_STATES, type DeployState } from "@/server/db/schema";
import { USAGE_RETENTION_HOURS, USAGE_WINDOWS, type UsageWindow } from "@/server/usage-advisor";

const windowInput = z.enum(["24h", "7d", "30d"]).default("7d")
  .describe("Recent usage window. Resource samples are retained for at most seven days, so a 30d request reports at most 168 hours of sample coverage.");

const projectUsageSchema = z.object({
  projectId: z.string().describe("Id of the owned project whose service samples are summarized."),
  slug: z.string().describe("Project slug, used to sort the account's project rows."),
  memMeanMb: z.number().nullable().describe("Mean of non-null service memory samples in megabytes; null when no memory values were sampled."),
  memPeakMb: z.number().nullable().describe("Peak non-null service memory sample in megabytes; null when no memory values were sampled."),
  cpuMeanPercent: z.number().nullable().describe("Mean of non-null service CPU samples as a percentage of one core; null when no CPU values were sampled."),
  cpuPeakPercent: z.number().nullable().describe("Peak non-null service CPU sample as a percentage of one core; it can exceed 100."),
  sampleCount: z.number().int().nonnegative().describe("Number of project sample rows in the effective sample window, including rows without release attribution."),
}).describe("Usage rollup for one owned project.");

const deploymentCountsSchema = z.object({
  total: z.number().int().nonnegative().describe("Deployments created in the requested window across all owned projects."),
  succeeded: z.number().int().nonnegative().describe("Deployments in the ready state during the requested window."),
  failed: z.number().int().nonnegative().describe("Deployments in the error state during the requested window."),
  byState: z.record(
    z.enum(DEPLOY_STATES),
    z.number().int().nonnegative().describe("Number of deployments created in the requested window with this state.")
  ).describe("Counts for every deployment state, including states with zero deployments."),
}).describe("Deployment counts across owned projects.");

const serverUsageSchema = z.object({
  serverId: z.string().describe("Id of the owned server whose whole-server samples are summarized."),
  name: z.string().describe("The server's stored Nest username."),
  cpuLoadPeak: z.number().nullable().describe("Peak stored CPU load average; null when no CPU load samples were recorded."),
  memPeakMb: z.number().nullable().describe("Peak whole-server memory use in megabytes; null when no memory samples were recorded."),
  diskUsedPeakMb: z.number().nullable().describe("Peak whole-server disk use in megabytes; null when no disk samples were recorded."),
}).describe("Whole-server sample peaks for one owned server.");

const accountUsageSchema = z.object({
  window: z.enum(["24h", "7d", "30d"]).describe("Requested reporting window."),
  generatedAt: z.string().describe("ISO timestamp at which this database rollup was read."),
  sampleCoverageHours: z.number().int().nonnegative().describe("Effective sample lookback after the seven-day retention cap; deployment counts still use the full requested window."),
  projects: z.array(projectUsageSchema).describe("Owned project usage rows sorted by slug."),
  deployments: deploymentCountsSchema.describe("Deployment counts across owned projects in the requested window."),
  servers: z.array(serverUsageSchema).describe("Owned servers with peaks from whole-server usage samples in the effective sample window."),
}).describe("Deterministic account-wide resource usage rollup.");

const numericOrNull = (value: number | string | null | undefined): number | null =>
  value === null || value === undefined ? null : Number(value);

export async function apiGetAccountUsage(p: Principal, window: UsageWindow) {
  requireScope(p, "resources:read");

  const now = new Date();
  const requestedWindowHours = USAGE_WINDOWS[window];
  const sampleCoverageHours = Math.min(requestedWindowHours, USAGE_RETENTION_HOURS);
  const requestedSince = new Date(now.getTime() - requestedWindowHours * 3_600_000);
  const sampleSince = new Date(now.getTime() - sampleCoverageHours * 3_600_000);
  const db = await getDb();
  // A token limited to selected projects counts only those. Server peaks are whole-container figures.
  const selected = p.projectIds?.length ? inArray(schema.projects.id, p.projectIds) : undefined;

  const projects = await db
    .select({ projectId: schema.projects.id, slug: schema.projects.slug })
    .from(schema.projects)
    .where(and(eq(schema.projects.userId, p.userId), selected))
    .orderBy(asc(schema.projects.slug))
    .all();

  const projectSamples = await db
    .select({
      projectId: schema.projectSamples.projectId,
      memMeanMb: avg(schema.projectSamples.memMb),
      memPeakMb: max(schema.projectSamples.memMb),
      cpuMeanPercent: avg(schema.projectSamples.cpuPercent),
      cpuPeakPercent: max(schema.projectSamples.cpuPercent),
      sampleCount: count(schema.projectSamples.id),
    })
    .from(schema.projectSamples)
    .innerJoin(schema.projects, eq(schema.projects.id, schema.projectSamples.projectId))
    .where(and(
      eq(schema.projects.userId, p.userId),
      selected,
      gte(schema.projectSamples.at, sampleSince),
      lte(schema.projectSamples.at, now),
    ))
    .groupBy(schema.projectSamples.projectId)
    .all();
  const projectSamplesById = new Map(projectSamples.map((row) => [row.projectId, row]));

  const deploymentRows = await db
    .select({ state: schema.deployments.state, count: count(schema.deployments.id) })
    .from(schema.deployments)
    .innerJoin(schema.projects, eq(schema.projects.id, schema.deployments.projectId))
    .where(and(
      eq(schema.projects.userId, p.userId),
      selected,
      gte(schema.deployments.createdAt, requestedSince),
      lte(schema.deployments.createdAt, now),
    ))
    .groupBy(schema.deployments.state)
    .all();
  const byState = Object.fromEntries(DEPLOY_STATES.map((state) => [state, 0])) as Record<DeployState, number>;
  for (const row of deploymentRows) byState[row.state] = row.count;
  const total = Object.values(byState).reduce((sum, value) => sum + value, 0);

  const servers = await db
    .select({ serverId: schema.servers.id, name: schema.servers.nestUsername })
    .from(schema.servers)
    .where(eq(schema.servers.userId, p.userId))
    .orderBy(asc(schema.servers.nestUsername))
    .all();
  const serverSamples = await db
    .select({
      serverId: schema.usageSamples.serverId,
      cpuLoadPeak: max(schema.usageSamples.cpuLoad),
      memPeakMb: max(schema.usageSamples.memUsedMb),
      diskUsedPeakMb: max(schema.usageSamples.diskUsedMb),
    })
    .from(schema.usageSamples)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.usageSamples.serverId))
    .where(and(
      eq(schema.servers.userId, p.userId),
      gte(schema.usageSamples.at, sampleSince),
      lte(schema.usageSamples.at, now),
    ))
    .groupBy(schema.usageSamples.serverId)
    .all();
  const serverSamplesById = new Map(serverSamples.map((row) => [row.serverId, row]));

  return {
    usage: {
      window,
      generatedAt: now.toISOString(),
      sampleCoverageHours,
      projects: projects.map((project) => {
        const samples = projectSamplesById.get(project.projectId);
        return {
          projectId: project.projectId,
          slug: project.slug,
          memMeanMb: numericOrNull(samples?.memMeanMb),
          memPeakMb: numericOrNull(samples?.memPeakMb),
          cpuMeanPercent: numericOrNull(samples?.cpuMeanPercent),
          cpuPeakPercent: numericOrNull(samples?.cpuPeakPercent),
          sampleCount: samples?.sampleCount ?? 0,
        };
      }),
      deployments: { total, succeeded: byState.ready, failed: byState.error, byState },
      servers: servers.map((server) => {
        const samples = serverSamplesById.get(server.serverId);
        return {
          serverId: server.serverId,
          name: server.name,
          cpuLoadPeak: numericOrNull(samples?.cpuLoadPeak),
          memPeakMb: numericOrNull(samples?.memPeakMb),
          diskUsedPeakMb: numericOrNull(samples?.diskUsedPeakMb),
        };
      }),
    },
  };
}

export const ACCOUNT_USAGE_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "get_usage",
    method: "GET",
    path: "/usage",
    scope: "resources:read",
    bucket: "read",
    tag: "Resources",
    summary: "Read account usage history",
    description: "Return deterministic account-wide CPU, memory, disk, and deployment rollups using stored samples only. Every project and server query is restricted to the authenticated principal's account. Per-project CPU and memory means ignore null values, and peaks are the highest non-null values. Egg retains at most seven days of resource samples: 30d requests disclose and query at most 168 sample-coverage hours while deployment counts span the full requested window. No live container or SSH probe runs.",
    pathParams: {},
    query: { window: windowInput },
    response: z.object({ usage: accountUsageSchema.describe("Account usage rollup and sample coverage.") }),
    errors: [400],
    run: (p, i) => apiGetAccountUsage(p, i.window),
  }),
];
