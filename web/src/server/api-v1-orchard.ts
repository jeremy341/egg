import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { tagAudit } from "@/server/api-v1-audit";
import { endpoint, flagInput, projectIdInput, type Endpoint } from "@/server/api-v1-kit";
import { HttpError, notFound } from "@/server/http";
import { hookStatus } from "@/server/hooks";
import {
  createJob,
  deleteJob as deleteScheduledJob,
  fetchJobRunHistory,
  fetchJobStatuses,
  jobInput,
  listJobs,
  type JobStatus,
  type JobRunView,
  type JobView,
} from "@/server/scheduled-jobs";

const projectId = projectIdInput;
const jobId = z.string().trim().min(1).max(100).describe("The scheduled job id.");
const confirmName = z.string().min(1).max(100).describe("The exact resource name to confirm this action.");
const jobSchema = z.object({
  id: z.string(),
  name: z.string(),
  schedule: z.string(),
  timeZone: z.string(),
  description: z.string(),
  command: z.string(),
  steps: z.array(z.string()),
  enabled: z.boolean(),
  nextRunAt: z.string().nullable(),
  timeoutSeconds: z.number().int(),
});
const jobStatusSchema = z.object({
  id: z.string(),
  state: z.enum(["running", "failed", "ok", "never", "missing"]),
  exitCode: z.number().int().nullable(),
  lastEndedAt: z.string().nullable(),
  armed: z.boolean(),
});
const jobRunSchema: z.ZodType<JobRunView> = z.object({
  runId: z.string(),
  state: z.enum(["running", "cancelling", "succeeded", "failed", "cancelled", "unknown"]),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  exitStatus: z.string().nullable(),
  refreshed: z.boolean(),
});

async function findJob(userId: string, projectIdValue: string, jobIdValue: string): Promise<JobView> {
  const job = (await listJobs(userId, projectIdValue)).find((item) => item.id === jobIdValue);
  if (!job) throw notFound("Scheduled job not found");
  return job;
}

export async function apiListDeployWebhookTokens(p: Principal, projectIdValue: string) {
  requireScope(p, "deployments:read");
  const status = await hookStatus(p.userId, projectIdValue);
  // Egg has one hook per project and stores no token id or recoverable token.
  return {
    tokens: status.active
      ? [{ active: true, createdAt: status.createdAt?.toISOString() ?? null }]
      : [],
  };
}

export async function apiListJobs(p: Principal, projectIdValue: string, includeStatus = false) {
  requireScope(p, "jobs:read");
  const jobs = await listJobs(p.userId, projectIdValue);
  if (!includeStatus) return { jobs };
  return { jobs, status: await fetchJobStatuses(p.userId, projectIdValue) };
}

export async function apiCreateJob(
  p: Principal,
  projectIdValue: string,
  input: z.output<typeof jobInput>
) {
  requireScope(p, "jobs:write");
  const job = await tagAudit(
    p,
    "job.create",
    () => createJob(p.userId, projectIdValue, input),
    { name: input.name }
  );
  return { job };
}

export async function apiListJobRuns(p: Principal, projectIdValue: string, jobIdValue: string) {
  requireScope(p, "jobs:read");
  const history = await fetchJobRunHistory(p.userId, projectIdValue, jobIdValue);
  let status: JobStatus | null = null;
  try {
    status = (await fetchJobStatuses(p.userId, projectIdValue)).find((entry) => entry.id === jobIdValue) ?? null;
  } catch (error) {
    if (!(error instanceof HttpError) || (error.status !== 502 && error.status !== 504)) throw error;
  }
  return { jobId: jobIdValue, ...history, status };
}

export async function apiDeleteJob(
  p: Principal,
  projectIdValue: string,
  jobIdValue: string,
  confirmation: string
) {
  requireScope(p, "jobs:write");
  const job = await findJob(p.userId, projectIdValue, jobIdValue);
  await tagAudit(p, "job.delete", () => deleteScheduledJob(p.userId, projectIdValue, jobIdValue, confirmation), { name: job.name });
  return { deleted: true, jobId: jobIdValue };
}

export const ORCHARD_ENDPOINTS: Endpoint[] = [



  endpoint({
    id: "list_deploy_webhook_tokens",
    method: "GET",
    path: "/projects/{projectId}/hook",
    scope: "deployments:read",
    bucket: "read",
    tag: "Deployments",
    summary: "List deploy webhook token status",
    description: "Egg has one deploy hook per project. This returns whether it is active and when it was created; it never returns the token or URL. The hook has no listable token id, so this is a partial match for token inventory.",
    pathParams: { projectId },
    response: z.object({
      tokens: z.array(z.object({ active: z.boolean(), createdAt: z.string().nullable() })),
    }),
    errors: [400, 404],
    run: (p, i) => apiListDeployWebhookTokens(p, i.projectId),
  }),
  endpoint({
    id: "list_jobs",
    method: "GET",
    path: "/projects/{projectId}/jobs",
    scope: "jobs:read",
    bucket: "read",
    tag: "Deployments",
    summary: "List scheduled jobs",
    description: "List this project's scheduled jobs, ordered command steps, IANA time zones and next run times. Set status=true to also read each timer's systemd status.",
    pathParams: { projectId },
    query: { status: flagInput.default(false).describe("Also read current systemd status for each job." ) },
    response: z.object({ jobs: z.array(jobSchema), status: z.array(jobStatusSchema).optional() }),
    errors: [400, 404, 502, 504],
    run: (p, i) => apiListJobs(p, i.projectId, i.status),
  }),

  endpoint({
    id: "create_job",
    method: "POST",
    path: "/projects/{projectId}/jobs",
    scope: "jobs:write",
    bucket: "ssh",
    status: 201,
    tag: "Deployments",
    summary: "Create a scheduled job",
    description: "Create a scheduled job with one command or an ordered list of commands. Each command runs in order during one systemd activation; schedule times use the supplied IANA time zone.",
    pathParams: { projectId },
    body: jobInput.shape,
    response: z.object({ job: jobSchema }),
    errors: [400, 404, 409, 502],
    run: (p, i) => apiCreateJob(p, i.projectId, i),
  }),


  endpoint({
    id: "list_job_runs",
    method: "GET",
    path: "/projects/{projectId}/jobs/{jobId}/runs",
    scope: "jobs:read",
    bucket: "ssh",
    tag: "Deployments",
    summary: "List scheduled-job invocation history",
    description: "List the bounded history of systemd invocations for this job, with each InvocationID, state, timestamps and exit status. The response says whether the container supported invocation ids and whether its journal state was refreshed.",
    pathParams: { projectId, jobId },
    response: z.object({
      jobId: z.string(),
      invocationIdsSupported: z.boolean().nullable(),
      journalMarkersInstalled: z.boolean().nullable(),
      refreshed: z.boolean(),
      runs: z.array(jobRunSchema),
      status: jobStatusSchema.nullable(),
    }),
    errors: [400, 404, 502, 504],
    run: (p, i) => apiListJobRuns(p, i.projectId, i.jobId),
  }),

  endpoint({
    id: "delete_job",
    method: "DELETE",
    path: "/projects/{projectId}/jobs/{jobId}",
    scope: "jobs:write",
    bucket: "ssh",
    tag: "Deployments",
    summary: "Delete a scheduled job",
    description: "Permanently remove the job and its systemd units. confirmName must exactly match the job name.",
    pathParams: { projectId, jobId },
    body: { confirmName },
    response: z.object({ deleted: z.boolean(), jobId: z.string() }),
    errors: [400, 404, 409, 502],
    destructive: true,
    run: (p, i) => apiDeleteJob(p, i.projectId, i.jobId, i.confirmName),
  }),





];
