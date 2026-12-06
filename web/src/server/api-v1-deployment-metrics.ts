import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { deploymentIdInput, endpoint, NOT_FOUND_NOTE, type Endpoint } from "@/server/api-v1-kit";
import { deploymentServiceMetrics } from "@/server/queries";

const hoursInput = z.coerce.number().int().min(1).max(168).default(24)
  .describe("How many recent hours to include, from 1 to 168. Defaults to 24.");

const metricPointSchema = z.object({
  at: z.string().datetime().describe("Sample time in UTC, or the end of a condensed sample group."),
  memMb: z.number().nullable().describe("Measured service memory in MB; condensed points use the mean of their samples."),
  cpuPercent: z.number().nullable().describe("Estimated service CPU as a share of one core in percent; condensed points use the mean of their samples."),
});

const deploymentMetricsSchema = z.object({
  deploymentId: z.string(),
  projectId: z.string(),
  projectSlug: z.string(),
  hours: z.number().int().min(1).max(168),
  sampleCount: z.number().int().nonnegative().describe("Number of release-attributed source samples in the requested window."),
  sampled: z.boolean().describe("True when the returned points condense multiple source samples."),
  memPeakMb: z.number().nullable().describe("Highest measured service memory across all source samples in the requested window."),
  cpuPeakPercent: z.number().nullable().describe("Highest estimated service CPU across all source samples in the requested window."),
  points: z.array(metricPointSchema).describe("At most 300 chronological points. Old samples without verified release attribution are excluded."),
}).meta({ id: "DeploymentMetrics" });

const MAX_POINTS = 300;

function mean(values: Array<number | null>): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length ? present.reduce((sum, value) => sum + value, 0) / present.length : null;
}

export async function apiGetDeploymentMetrics(p: Principal, deploymentId: string, hours: number) {
  requireScope(p, "deployments:read");
  const metrics = await deploymentServiceMetrics(p.userId, deploymentId, hours);
  const sampled = metrics.points.length > MAX_POINTS;
  const points = sampled
    ? Array.from({ length: MAX_POINTS }, (_, index) => {
        const start = Math.floor(index * metrics.points.length / MAX_POINTS);
        const end = Math.floor((index + 1) * metrics.points.length / MAX_POINTS);
        const group = metrics.points.slice(start, end);
        return {
          at: new Date(group[group.length - 1].at).toISOString(),
          memMb: mean(group.map((point) => point.memMb)),
          cpuPercent: mean(group.map((point) => point.cpuPercent)),
        };
      })
    : metrics.points.map((point) => ({
        at: new Date(point.at).toISOString(),
        memMb: point.memMb,
        cpuPercent: point.cpuPercent,
      }));

  return {
    metrics: {
      deploymentId: metrics.deploymentId,
      projectId: metrics.projectId,
      projectSlug: metrics.projectSlug,
      hours: metrics.hours,
      sampleCount: metrics.sampleCount,
      sampled,
      memPeakMb: metrics.memPeakMb,
      cpuPeakPercent: metrics.cpuPeakPercent,
      points,
    },
  };
}

export const DEPLOYMENT_METRICS_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "get_deployment_metrics",
    method: "GET",
    path: "/deployments/{deploymentId}/metrics",
    scope: "deployments:read",
    bucket: "read",
    tag: "Deployments",
    summary: "Read deployment service metrics",
    description: `Read up to 168 hours of service samples attributed to this deployment by a stable, valid Egg current-release link. Peaks cover all source samples; long histories return at most 300 condensed points. Samples collected before release attribution began, or when the remote release could not be verified, are excluded. This is one project service series, not separate per-pod or Compose service series. ${NOT_FOUND_NOTE}`,
    pathParams: { deploymentId: deploymentIdInput },
    query: { hours: hoursInput },
    response: z.object({ metrics: deploymentMetricsSchema }),
    errors: [400, 404],
    run: (p, i) => apiGetDeploymentMetrics(p, i.deploymentId, i.hours),
  }),
];
