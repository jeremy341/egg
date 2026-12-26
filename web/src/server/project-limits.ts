import { eq } from "drizzle-orm";
import { audit } from "@/server/audit";
import { getDb, schema } from "@/server/db";
import { HttpError } from "@/server/http";
import { assertProjectWithinBudget } from "@/server/member-quotas";

export const MIN_PROJECT_CPU_CORES = 0;
export const MAX_PROJECT_CPU_CORES = 16;
export const MAX_PROJECT_CPU_DECIMAL_PLACES = 2;
export const MIN_PROJECT_MEMORY_LIMIT_MB = 128;
export const MAX_PROJECT_MEMORY_LIMIT_MB = 65_536;

export type ResourceLimits = {
  cpuCores: number | null;
  memoryLimitMb: number | null;
};

export type ProjectResourceLimits = ResourceLimits & {
  /** Null until the project has saved limits for the first time. */
  updatedAt: string | null;
};

export type ResourceLimitsPatch = {
  cpuCores?: number | null;
  memoryLimitMb?: number | null;
};

function cpuCoresProblem(value: number): string | null {
  if (!Number.isFinite(value) || value <= MIN_PROJECT_CPU_CORES) {
    return "CPU cores must be greater than 0.";
  }
  if (value > MAX_PROJECT_CPU_CORES) {
    return `CPU cores cannot exceed ${MAX_PROJECT_CPU_CORES}.`;
  }
  const scaled = 10 ** MAX_PROJECT_CPU_DECIMAL_PLACES;
  if (Math.round(value * scaled) / scaled !== value) {
    return `CPU cores may have at most ${MAX_PROJECT_CPU_DECIMAL_PLACES} decimal places.`;
  }
  return null;
}

function memoryLimitProblem(value: number): string | null {
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    return "Memory limit must be a whole number of megabytes.";
  }
  if (value < MIN_PROJECT_MEMORY_LIMIT_MB) {
    return `Memory limit must be at least ${MIN_PROJECT_MEMORY_LIMIT_MB} MB.`;
  }
  if (value > MAX_PROJECT_MEMORY_LIMIT_MB) {
    return `Memory limit cannot exceed ${MAX_PROJECT_MEMORY_LIMIT_MB} MB.`;
  }
  return null;
}

function validatePatch(input: ResourceLimitsPatch): void {
  const hasCpuCores = input.cpuCores !== undefined;
  const hasMemoryLimitMb = input.memoryLimitMb !== undefined;
  if (!hasCpuCores && !hasMemoryLimitMb) {
    throw new HttpError(400, "Send at least one resource limit to change.", "validation");
  }

  if (input.cpuCores !== undefined && input.cpuCores !== null) {
    const problem = cpuCoresProblem(input.cpuCores);
    if (problem) throw new HttpError(400, problem, "validation");
  }
  if (input.memoryLimitMb !== undefined && input.memoryLimitMb !== null) {
    const problem = memoryLimitProblem(input.memoryLimitMb);
    if (problem) throw new HttpError(400, problem, "validation");
  }
}

/** Read the stored ceilings, using null for any limit that has not been set. */
export async function projectResourceLimitsStateFor(projectId: string): Promise<ProjectResourceLimits> {
  const db = await getDb();
  const row = await db
    .select()
    .from(schema.projectResourceLimits)
    .where(eq(schema.projectResourceLimits.projectId, projectId))
    .get();

  return row
    ? {
        cpuCores: row.cpuCores,
        memoryLimitMb: row.memoryLimitMb,
        updatedAt: row.updatedAt.toISOString(),
      }
    : { cpuCores: null, memoryLimitMb: null, updatedAt: null };
}

/** Read just the runtime ceilings for deployment code. */
export async function resourceLimitsFor(projectId: string): Promise<ResourceLimits> {
  const { cpuCores, memoryLimitMb } = await projectResourceLimitsStateFor(projectId);
  // A production deploy is refused when its owner's organization budget does not cover these ceilings.
  await assertProjectWithinBudget(await getDb(), projectId, { cpuCores, memoryLimitMb });
  return { cpuCores, memoryLimitMb };
}

/** Validate and upsert the supplied fields; omitted fields keep their current value. */
export async function setProjectResourceLimits(
  userId: string,
  projectId: string,
  input: ResourceLimitsPatch
): Promise<ProjectResourceLimits> {
  validatePatch(input);

  const now = new Date();
  const hasCpuCores = input.cpuCores !== undefined;
  const hasMemoryLimitMb = input.memoryLimitMb !== undefined;
  const set: { cpuCores?: number | null; memoryLimitMb?: number | null; updatedAt: Date } = { updatedAt: now };
  if (hasCpuCores) set.cpuCores = input.cpuCores!;
  if (hasMemoryLimitMb) set.memoryLimitMb = input.memoryLimitMb!;

  const db = await getDb();
  // The budget check and the write are one transaction, so two concurrent changes cannot both pass.
  await db.transaction(async (tx) => {
    const current = await tx
      .select()
      .from(schema.projectResourceLimits)
      .where(eq(schema.projectResourceLimits.projectId, projectId))
      .get();
    await assertProjectWithinBudget(tx, projectId, {
      cpuCores: hasCpuCores ? (input.cpuCores ?? null) : (current?.cpuCores ?? null),
      memoryLimitMb: hasMemoryLimitMb ? (input.memoryLimitMb ?? null) : (current?.memoryLimitMb ?? null),
    });
    await tx
      .insert(schema.projectResourceLimits)
      .values({
        projectId,
        cpuCores: input.cpuCores ?? null,
        memoryLimitMb: input.memoryLimitMb ?? null,
        updatedAt: now,
      })
      .onConflictDoUpdate({ target: schema.projectResourceLimits.projectId, set });
  });

  const limits = await projectResourceLimitsStateFor(projectId);
  await audit(userId, "resource-limits.set", projectId, {
    cpuCores: limits.cpuCores,
    memoryLimitMb: limits.memoryLimitMb,
  });
  return limits;
}
