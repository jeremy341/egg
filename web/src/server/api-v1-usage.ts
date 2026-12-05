import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { endpoint, NOT_FOUND_NOTE, projectIdInput, type Endpoint } from "@/server/api-v1-kit";
import { projectUsageSeries } from "@/server/queries";
import {
  analyzeProjectUsage,
  USAGE_WINDOWS,
  type UsageWindow,
} from "@/server/usage-advisor";

const windowInput = z.enum(["24h", "7d", "30d"]).default("7d")
  .describe("Recent sample window. Egg retains at most seven days of resource samples, so a 30d request reports the shorter available coverage.");

const metricSummarySchema = z.object({
  mean: z.number().nullable(),
  p95: z.number().nullable().describe("95th percentile using linear interpolation between ordered samples."),
  sampleCount: z.number().int().nonnegative(),
});

const usageSummarySchema = z.object({
  projectId: z.string(),
  projectSlug: z.string(),
  serverId: z.string(),
  window: z.enum(["24h", "7d", "30d"]),
  windowHours: z.number().int(),
  dataCoverage: z.object({
    retentionLimitHours: z.number().int(),
    effectiveWindowHours: z.number().int(),
    projectHours: z.number().nonnegative().describe("Span between the first and last project service samples returned."),
    serverHours: z.number().nonnegative().describe("Span between the first and last shared-server samples returned."),
    combinedHours: z.number().nonnegative().describe("The smaller of the project and server sample spans."),
    retentionLimited: z.boolean(),
    projectSampleCount: z.number().int().nonnegative(),
    serverSampleCount: z.number().int().nonnegative(),
  }),
  cpu: metricSummarySchema.describe("Per-project service CPU as a share of one core, in percent; it can exceed 100."),
  memory: metricSummarySchema.extend({ unit: z.literal("MB") })
    .describe("Per-project service memory in MB."),
  restartCount: z.number().int().nonnegative().nullable()
    .describe("Sum of positive systemd restart-counter changes between in-window samples; null when fewer than two counters exist."),
  restartCounterResets: z.number().int().nonnegative()
    .describe("Observed counter decreases. They are reported separately and are not counted as restarts."),
  restartSampleCount: z.number().int().nonnegative(),
  server: z.object({
    cpu: metricSummarySchema.extend({ unit: z.literal("percent_of_host_capacity") }),
    memory: metricSummarySchema.extend({
      unit: z.literal("percent_of_host_capacity"),
      meanUsedMb: z.number().nullable(),
      p95UsedMb: z.number().nullable(),
      minimumMeasuredTotalMb: z.number().nullable(),
    }),
    disk: metricSummarySchema.extend({
      unit: z.literal("percent_of_host_capacity"),
      growth: z.object({
        source: z.literal("shared_server"),
        sampleCount: z.number().int().nonnegative(),
        startAt: z.number().int(),
        endAt: z.number().int(),
        startUsedMb: z.number(),
        endUsedMb: z.number(),
        changeMb: z.number(),
        elapsedHours: z.number().positive(),
        mbPerDay: z.number(),
        monotonicNondecreasing: z.boolean(),
      }).nullable().describe("Absolute disk growth on the shared server, not disk use attributable to this project."),
    }),
  }),
  alertThresholds: z.object({
    cpuPercent: z.number(),
    memoryPercent: z.number(),
    diskPercent: z.number(),
  }).describe("This project's configured thresholds; CPU, memory and disk alert readings are shared-server measurements."),
}).meta({ id: "ProjectUsageSummary" });

const recommendationSchema = z.object({
  ruleId: z.string().describe("Stable id of the deterministic rule that emitted this advisory."),
  scope: z.enum(["project_service", "shared_server"]),
  title: z.string(),
  message: z.string(),
  advisoryOnly: z.literal(true),
  evidence: z.record(z.string(), z.number()).describe("The measured values and rule thresholds used to produce this advisory."),
}).meta({ id: "UsageRecommendation" });

const usageWindowHours = (window: UsageWindow) => USAGE_WINDOWS[window];

async function loadUsage(p: Principal, projectId: string, window: UsageWindow) {
  requireScope(p, "resources:read");
  const now = Date.now();
  const data = await projectUsageSeries(
    p.userId,
    projectId,
    new Date(now - usageWindowHours(window) * 3_600_000),
    new Date(now)
  );
  return analyzeProjectUsage({
    projectId: data.project.id,
    projectSlug: data.project.slug,
    serverId: data.project.serverId,
    window,
    now,
    alertThresholds: {
      cpuPercent: data.project.alertCpuPct,
      memoryPercent: data.project.alertMemPct,
      diskPercent: data.project.alertDiskPct,
    },
    projectSamples: data.projectSamples,
    serverSamples: data.serverSamples,
  });
}

export async function apiGetProjectUsage(p: Principal, projectId: string, window: UsageWindow) {
  const result = await loadUsage(p, projectId, window);
  return { usage: result.usage };
}

export async function apiGetProjectUsageRecommendations(p: Principal, projectId: string, window: UsageWindow) {
  const result = await loadUsage(p, projectId, window);
  return {
    projectId: result.usage.projectId,
    window: result.usage.window,
    recommendations: result.recommendations,
  };
}

export const USAGE_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "get_project_usage",
    method: "GET",
    path: "/projects/{projectId}/usage",
    scope: "resources:read",
    bucket: "read",
    tag: "Resources",
    summary: "Read project usage history",
    description: `Summarize measured service CPU, memory and restart samples alongside shared-server CPU, memory and disk history for the selected project. Disk growth and host readings are shared-server context and are not attributed to the project. Egg retains up to seven days of these resource samples; a 30d request discloses the shorter observed coverage. No live container probe is run. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId: projectIdInput },
    query: { window: windowInput },
    response: z.object({ usage: usageSummarySchema }),
    errors: [400, 404],
    run: (p, i) => apiGetProjectUsage(p, i.projectId, i.window),
  }),
  endpoint({
    id: "get_project_usage_recommendations",
    method: "GET",
    path: "/projects/{projectId}/usage/recommendations",
    scope: "resources:read",
    bucket: "read",
    tag: "Resources",
    summary: "Read project usage recommendations",
    description: `Return deterministic, advisory-only rules with their evidence and rule ids. Rules use measured project service samples, shared-server resource history, this project's alert thresholds, and observed restart counters; they do not automatically change configuration or assign shared-server usage to a project. Supports 24h, 7d and 30d windows (default 7d), subject to Egg's seven-day sample retention. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId: projectIdInput },
    query: { window: windowInput },
    response: z.object({
      projectId: z.string(),
      window: z.enum(["24h", "7d", "30d"]),
      recommendations: z.array(recommendationSchema),
    }),
    errors: [400, 404],
    run: (p, i) => apiGetProjectUsageRecommendations(p, i.projectId, i.window),
  }),
];
