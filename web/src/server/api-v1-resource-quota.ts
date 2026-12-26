import { and, count, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { assertAccountWideToken, requireScope, type Principal } from "@/server/api-tokens";
import { endpoint, projectIdInput, type Endpoint, NOT_FOUND_NOTE } from "@/server/api-v1-kit";
import { getDb, schema } from "@/server/db";
import { dockerContainerName } from "@/server/deploy/remote";
import { serverDiscriminator, unitName } from "@/server/deploy/layout";
import { notFound } from "@/server/http";
import {
  MAX_MEMBER_CPU_CORES,
  MAX_MEMBER_MEMORY_LIMIT_MB,
  MIN_MEMBER_MEMORY_LIMIT_MB,
  readMemberBudget,
  setMemberBudget,
} from "@/server/member-quotas";
import { getServerForUser, withServerSession } from "@/server/servers";
import { SshError, shellQuote } from "@/server/ssh/connection";

const MEBIBYTE = 1024 * 1024;

type Limits = { cpuLimitCores: number | null; memoryLimitMb: number | null };

function positiveNumber(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  const value = Number(raw.trim());
  return Number.isFinite(value) && value > 0 ? value : null;
}

function memoryLimitMb(raw: string | undefined): number | null {
  const bytes = positiveNumber(raw);
  return bytes === null ? null : bytes / MEBIBYTE;
}

function systemdCpuCores(raw: string | undefined): number | null {
  if (!raw) return null;
  const match = /^(\d+(?:\.\d+)?)(ns|us|µs|ms|s|min|h)$/.exec(raw.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const seconds = amount * ({ ns: 1e-9, us: 1e-6, "µs": 1e-6, ms: 1e-3, s: 1, min: 60, h: 3600 } as const)[match[2] as "ns" | "us" | "µs" | "ms" | "s" | "min" | "h"];
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function parseSystemdLimits(stdout: string): Limits {
  const values = new Map(
    stdout.split(/\r?\n/).flatMap((line) => {
      const separator = line.indexOf("=");
      return separator < 0 ? [] : [[line.slice(0, separator), line.slice(separator + 1)] as const];
    })
  );
  return {
    cpuLimitCores: systemdCpuCores(values.get("cpu")),
    memoryLimitMb: memoryLimitMb(values.get("memory")),
  };
}

function parseDockerLimits(stdout: string): Limits {
  const [memory, nanoCpus, cpuQuota, cpuPeriod] = stdout.trim().split("|");
  const nano = positiveNumber(nanoCpus);
  const quota = positiveNumber(cpuQuota);
  const period = positiveNumber(cpuPeriod);
  const cpuLimitCores = nano !== null ? nano / 1_000_000_000 : quota !== null && period !== null ? quota / period : null;
  return {
    cpuLimitCores: cpuLimitCores !== null && Number.isFinite(cpuLimitCores) && cpuLimitCores > 0 ? cpuLimitCores : null,
    memoryLimitMb: memoryLimitMb(memory),
  };
}

function limitsScript(project: typeof schema.projects.$inferSelect, serverId: string) {
  const scope = serverDiscriminator(serverId);
  if (project.deploymentMode === "native") {
    const unit = shellQuote(unitName(project.slug, undefined, scope));
    return (
      `cpu=$(systemctl show ${unit} --property=CPUQuotaPerSecUSec --value 2>/dev/null || true)\n` +
      `memory=$(systemctl show ${unit} --property=MemoryMax --value 2>/dev/null || true)\n` +
      `printf 'cpu=%s\\nmemory=%s\\n' "$cpu" "$memory"\n`
    );
  }
  const container = shellQuote(dockerContainerName(project.slug, undefined, scope));
  return `docker inspect --format '{{.HostConfig.Memory}}|{{.HostConfig.NanoCpus}}|{{.HostConfig.CpuQuota}}|{{.HostConfig.CpuPeriod}}' ${container} 2>/dev/null || true\n`;
}

async function readLimits(project: typeof schema.projects.$inferSelect, serverId: string, server: Awaited<ReturnType<typeof getServerForUser>>): Promise<Limits> {
  try {
    const result = await withServerSession(server, (session) =>
      session.script(limitsScript(project, serverId), { timeoutMs: 15_000, maxOutputBytes: 1024 })
    );
    if (result.code !== 0) return { cpuLimitCores: null, memoryLimitMb: null };
    return project.deploymentMode === "native" ? parseSystemdLimits(result.stdout) : parseDockerLimits(result.stdout);
  } catch (error) {
    if (error instanceof SshError) return { cpuLimitCores: null, memoryLimitMb: null };
    throw error;
  }
}

export async function apiGetResourceQuota(p: Principal, projectId: string) {
  requireScope(p, "resources:read");
  const db = await getDb();
  const project = await db
    .select()
    .from(schema.projects)
    .where(and(eq(schema.projects.id, projectId), eq(schema.projects.userId, p.userId)))
    .get();
  if (!project) throw notFound("Project not found");

  const server = await getServerForUser(p.userId, project.serverId);
  const [projectSample, serverSample, serviceCount, limits] = await Promise.all([
    db
      .select({ memMb: schema.projectSamples.memMb, cpuPercent: schema.projectSamples.cpuPercent })
      .from(schema.projectSamples)
      .where(eq(schema.projectSamples.projectId, project.id))
      .orderBy(desc(schema.projectSamples.at))
      .limit(1)
      .get(),
    db
      .select({
        memUsedMb: schema.usageSamples.memUsedMb,
        memTotalMb: schema.usageSamples.memTotalMb,
        diskUsedMb: schema.usageSamples.diskUsedMb,
        diskTotalMb: schema.usageSamples.diskTotalMb,
      })
      .from(schema.usageSamples)
      .where(eq(schema.usageSamples.serverId, server.id))
      .orderBy(desc(schema.usageSamples.at))
      .limit(1)
      .get(),
    db
      .select({ value: count() })
      .from(schema.projects)
      .where(and(eq(schema.projects.serverId, server.id), eq(schema.projects.userId, p.userId)))
      .get(),
    readLimits(project, server.id, server),
  ]);

  return {
    project: {
      id: project.id,
      slug: project.slug,
      name: project.name,
      ...limits,
      cpuUsagePercent: projectSample?.cpuPercent ?? null,
      memoryUsageMb: projectSample?.memMb ?? null,
    },
    server: {
      serviceCount: serviceCount?.value ?? 0,
      memoryTotalMb: serverSample?.memTotalMb ?? null,
      memoryUsedMb: serverSample?.memUsedMb ?? null,
      diskTotalMb: serverSample?.diskTotalMb ?? null,
      diskUsedMb: serverSample?.diskUsedMb ?? null,
    },
  };
}

const orgIdInput = z.string().trim().min(1).max(100).describe("The organization's id, from list_organizations.");
const userIdInput = z.string().trim().min(1).max(100).describe("The member's user id, as shown in the organization's member list.");

const memberBudgetSchema = z.object({
  cpuCores: z.number().nullable().describe("CPU cores the member's projects there may reserve in total, or null for no budget."),
  memoryLimitMb: z.number().nullable().describe("Memory in MB the member's projects there may reserve in total, or null for no budget."),
  updatedAt: z.string().nullable().describe("When the budget was last saved, or null when there is none."),
});

const memberUsageSchema = z.object({
  projects: z.number().int().describe("Projects the member owns in the organization."),
  cpuCores: z.number().describe("CPU cores reserved by their project ceilings, summed."),
  memoryLimitMb: z.number().describe("Memory in MB reserved by their project ceilings, summed."),
  projectsWithoutCpuCeiling: z.number().int(),
  projectsWithoutMemoryCeiling: z.number().int(),
});

const memberCpuInput = z.number()
  .finite()
  .gt(0)
  .max(MAX_MEMBER_CPU_CORES)
  .refine((value) => Math.round(value * 100) / 100 === value, "Use at most 2 decimal places.")
  .nullable()
  .optional()
  .describe(`Optional CPU budget in cores, greater than 0 and at most ${MAX_MEMBER_CPU_CORES}. Send null to clear it.`);

const memberMemoryInput = z.number()
  .finite()
  .int()
  .min(MIN_MEMBER_MEMORY_LIMIT_MB)
  .max(MAX_MEMBER_MEMORY_LIMIT_MB)
  .nullable()
  .optional()
  .describe(`Optional memory budget in whole megabytes, from ${MIN_MEMBER_MEMORY_LIMIT_MB} through ${MAX_MEMBER_MEMORY_LIMIT_MB}. Send null to clear it.`);

export const RESOURCE_QUOTA_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "get_resource_quota",
    method: "GET",
    path: "/projects/{projectId}/resources/quota",
    scope: "resources:read",
    bucket: "ssh",
    tag: "Resources",
    summary: "Read a project's resource limits and usage",
    description: `Read the CPU and memory limits for one project and its latest sampled CPU and memory usage, plus the server's latest memory and disk measurements and count of the owner's projects on that server. A value is null when Egg has no measurement or configured limit. Requires resources:read and counts against the small SSH rate limit. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId: projectIdInput },
    response: z.object({
      project: z.object({
        id: z.string(),
        slug: z.string(),
        name: z.string(),
        cpuLimitCores: z.number().nullable(),
        memoryLimitMb: z.number().nullable(),
        cpuUsagePercent: z.number().nullable(),
        memoryUsageMb: z.number().nullable(),
      }),
      server: z.object({
        serviceCount: z.number().int(),
        memoryTotalMb: z.number().nullable(),
        memoryUsedMb: z.number().nullable(),
        diskTotalMb: z.number().nullable(),
        diskUsedMb: z.number().nullable(),
      }),
    }),
    errors: [404],
    run: (p, i) => apiGetResourceQuota(p, i.projectId),
  }),
  endpoint({
    id: "get_member_resource_quota",
    method: "GET",
    path: "/organizations/{orgId}/members/{userId}/resource-quota",
    scope: "resources:read",
    bucket: "read",
    tag: "Resources",
    summary: "Read a member's resource budget in an organization",
    description: `Read the CPU and memory budget for one member of an organization, and what their projects there reserve: the sum of their project ceilings, and how many projects have no ceiling for each resource. A null budget field means no budget, so nothing is limited. A member may read their own; owners and admins may read anyone's. Needs an account-wide token. ${NOT_FOUND_NOTE}`,
    pathParams: { orgId: orgIdInput, userId: userIdInput },
    response: z.object({ budget: memberBudgetSchema, usage: memberUsageSchema }),
    errors: [403, 404],
    run: (p, i) => apiGetMemberResourceQuota(p, i.orgId, i.userId),
  }),
  endpoint({
    id: "set_member_resource_quota",
    method: "PUT",
    path: "/organizations/{orgId}/members/{userId}/resource-quota",
    scope: "orgs:manage",
    bucket: "write",
    tag: "Resources",
    summary: "Set a member's resource budget in an organization",
    description: `Set or clear the CPU and memory budget for one member of an organization. A budget caps the total that the member's projects there may reserve through their ceilings. Send at least one field; omitted fields keep their value, and clearing both removes the budget. While a budget covers a resource, each of the member's projects there needs a ceiling for it, or it cannot deploy. A budget may not be set below what the member already reserves. Owners and admins of the organization only; needs an account-wide token. CPU is greater than 0, at most ${MAX_MEMBER_CPU_CORES}, with at most 2 decimal places; memory is a whole ${MIN_MEMBER_MEMORY_LIMIT_MB}–${MAX_MEMBER_MEMORY_LIMIT_MB} MB value. ${NOT_FOUND_NOTE}`,
    pathParams: { orgId: orgIdInput, userId: userIdInput },
    body: { cpuCores: memberCpuInput, memoryLimitMb: memberMemoryInput },
    response: z.object({ budget: memberBudgetSchema, usage: memberUsageSchema }),
    errors: [400, 403, 404, 409],
    run: (p, i) => apiSetMemberResourceQuota(p, i.orgId, i.userId, { cpuCores: i.cpuCores, memoryLimitMb: i.memoryLimitMb }),
  }),
];

/** Read a member's budget. Needs an account-wide token: an org budget is not something a project-limited token can see. */
export async function apiGetMemberResourceQuota(p: Principal, orgId: string, userId: string) {
  requireScope(p, "resources:read");
  assertAccountWideToken(p);
  return readMemberBudget(p.userId, orgId, userId);
}

/** Set or clear a member's budget. Needs an account-wide token, like the SCIM token, which is also organization-level. */
export async function apiSetMemberResourceQuota(
  p: Principal,
  orgId: string,
  userId: string,
  input: { cpuCores?: number | null; memoryLimitMb?: number | null }
) {
  requireScope(p, "orgs:manage");
  assertAccountWideToken(p);
  return setMemberBudget(p.userId, orgId, userId, input);
}
