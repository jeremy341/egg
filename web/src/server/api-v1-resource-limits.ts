import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { tagAudit } from "@/server/api-v1-audit";
import { endpoint, NOT_FOUND_NOTE, projectIdInput, type Endpoint } from "@/server/api-v1-kit";
import { getProjectForUser } from "@/server/projects";
import { HttpError } from "@/server/http";
import {
  MAX_PROJECT_CPU_CORES,
  MAX_PROJECT_CPU_DECIMAL_PLACES,
  MAX_PROJECT_MEMORY_LIMIT_MB,
  MIN_PROJECT_CPU_CORES,
  MIN_PROJECT_MEMORY_LIMIT_MB,
  projectResourceLimitsStateFor,
  setProjectResourceLimits,
  type ProjectResourceLimits,
  type ResourceLimitsPatch,
} from "@/server/project-limits";

/**
 * Per-project runtime resource limits: CPU and memory ceilings applied to a
 * production application on its Nest container. Null leaves that resource
 * under the server's runtime ceiling; previews keep the server ceiling.
 */

export type PublicResourceLimits = ProjectResourceLimits;

export const resourceLimitsSchema = z.object({
  cpuCores: z.number().nullable().describe("CPU cores allowed for the project, or null when no project ceiling is set."),
  memoryLimitMb: z.number().int().nullable().describe("Memory allowed in megabytes, or null when no project ceiling is set."),
  updatedAt: z.string().nullable().describe("When limits were last saved, or null before the first save."),
}).meta({ id: "ProjectResourceLimits" });

function isValidCpuCores(value: number): boolean {
  const factor = 10 ** MAX_PROJECT_CPU_DECIMAL_PLACES;
  return value > MIN_PROJECT_CPU_CORES && value <= MAX_PROJECT_CPU_CORES &&
    Number.isFinite(value) && Math.round(value * factor) / factor === value;
}

const cpuCoresInput = z.number()
  .finite()
  .gt(MIN_PROJECT_CPU_CORES)
  .max(MAX_PROJECT_CPU_CORES)
  .refine(isValidCpuCores, `Use no more than ${MAX_PROJECT_CPU_DECIMAL_PLACES} decimal places.`)
  .nullable()
  .optional()
  .describe(`Optional CPU ceiling in cores: greater than 0, at most ${MAX_PROJECT_CPU_CORES}, with at most ${MAX_PROJECT_CPU_DECIMAL_PLACES} decimal places. Send null to clear it.`);

const memoryLimitMbInput = z.number()
  .finite()
  .int()
  .min(MIN_PROJECT_MEMORY_LIMIT_MB)
  .max(MAX_PROJECT_MEMORY_LIMIT_MB)
  .nullable()
  .optional()
  .describe(`Optional memory ceiling in whole megabytes, from ${MIN_PROJECT_MEMORY_LIMIT_MB} through ${MAX_PROJECT_MEMORY_LIMIT_MB}. Send null to clear it.`);

export async function apiGetResourceLimits(p: Principal, projectId: string): Promise<{ limits: PublicResourceLimits }> {
  requireScope(p, "projects:read");
  await getProjectForUser(p.userId, projectId);
  return { limits: await projectResourceLimitsStateFor(projectId) };
}

export async function apiSetResourceLimits(
  p: Principal,
  projectId: string,
  input: ResourceLimitsPatch
): Promise<{ limits: PublicResourceLimits }> {
  requireScope(p, "projects:write");
  await getProjectForUser(p.userId, projectId);
  if (input.cpuCores === undefined && input.memoryLimitMb === undefined) {
    throw new HttpError(400, "Send at least one resource limit to change.", "validation");
  }

  const limits = await tagAudit(p, "resource-limits.set", () =>
    setProjectResourceLimits(p.userId, projectId, input)
  );
  return { limits };
}

export const RESOURCE_LIMIT_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "get_project_resource_limits",
    method: "GET",
    path: "/projects/{projectId}/resource-limits",
    scope: "projects:read",
    bucket: "read",
    tag: "Projects",
    summary: "Read project resource limits",
    description: `Return the project's production CPU and memory ceilings. Unset limits and updatedAt are null until saved; preview deployments keep the server's runtime ceilings. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId: projectIdInput },
    response: z.object({ limits: resourceLimitsSchema }),
    errors: [400, 404],
    run: (p, i) => apiGetResourceLimits(p, i.projectId),
  }),
  endpoint({
    id: "set_project_resource_limits",
    method: "PUT",
    path: "/projects/{projectId}/resource-limits",
    scope: "projects:write",
    bucket: "write",
    tag: "Projects",
    summary: "Set project resource limits",
    description: `Set or clear the project's production CPU and memory ceilings. Send at least one field; omitted fields keep their current value, and null clears that field. If both fields are null, both project ceilings are removed. Preview deployments keep the server's runtime ceilings. CPU must be greater than 0, at most ${MAX_PROJECT_CPU_CORES}, and use at most ${MAX_PROJECT_CPU_DECIMAL_PLACES} decimal places; memory must be a whole ${MIN_PROJECT_MEMORY_LIMIT_MB}–${MAX_PROJECT_MEMORY_LIMIT_MB} MB value. If the project's owner has a budget for that resource in the project's organization, a change that would take them past it, or that clears a ceiling the budget covers, returns 409 and changes nothing. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId: projectIdInput },
    body: { cpuCores: cpuCoresInput, memoryLimitMb: memoryLimitMbInput },
    response: z.object({ limits: resourceLimitsSchema }),
    errors: [400, 404, 409],
    run: (p, i) => apiSetResourceLimits(p, i.projectId, { cpuCores: i.cpuCores, memoryLimitMb: i.memoryLimitMb }),
  }),
];
