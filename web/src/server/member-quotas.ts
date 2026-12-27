import { and, eq } from "drizzle-orm";
import { getDb, schema, type Db } from "@/server/db";
import { HttpError, notFound } from "@/server/http";
import { assertOrgRole, orgRoleOf } from "@/server/organizations";

/**
 * A member's budget inside an organization: the CPU cores and memory (MB) that the projects they
 * own there may reserve between them, counted from each project's own ceilings (project-limits.ts).
 *
 * A budgeted resource needs a ceiling on every project the member owns there, because a project
 * without one is unbounded. So a budget is enforced in three places: a ceiling may not push the
 * total past the budget, a ceiling may not be cleared while a budget covers it, and a production
 * deploy is refused when its project's ceiling is missing or over. With no budget set, nothing
 * here runs and behaviour is unchanged. Preview deployments keep the server's own ceilings, so a
 * budget does not govern them, as it does not govern their ceilings today.
 *
 * Totals are summed in hundredths of a core, so 0.1 + 0.2 is exactly 0.3.
 */

export const MAX_MEMBER_CPU_CORES = 1024;
export const MIN_MEMBER_MEMORY_LIMIT_MB = 128;
export const MAX_MEMBER_MEMORY_LIMIT_MB = 1_048_576;

export type MemberBudget = { cpuCores: number | null; memoryLimitMb: number | null; updatedAt: string | null };

export type MemberUsage = {
  /** Projects the member owns in the organization. */
  projects: number;
  /** CPU cores reserved by their ceilings, summed. Projects without a CPU ceiling add nothing. */
  cpuCores: number;
  memoryLimitMb: number;
  projectsWithoutCpuCeiling: number;
  projectsWithoutMemoryCeiling: number;
};

export type MemberBudgetState = { budget: MemberBudget; usage: MemberUsage };

export type Ceilings = { cpuCores: number | null; memoryLimitMb: number | null };

/** The database or an open transaction. */
type Reader = Pick<Db, "select">;

/** Where a refusal is fixed. lib/deploy-timeline.ts shows messages with these words as written. */
const WHERE = "under Resource limits in the project's Settings";

const toHundredths = (cores: number) => Math.round(cores * 100);
const fromHundredths = (hundredths: number) => hundredths / 100;

async function budgetRow(db: Reader, orgId: string, userId: string) {
  return db
    .select()
    .from(schema.orgMemberResourceQuotas)
    .where(and(eq(schema.orgMemberResourceQuotas.orgId, orgId), eq(schema.orgMemberResourceQuotas.userId, userId)))
    .get();
}

/** What the member's projects in the organization reserve, leaving out `exceptProjectId` when given. */
async function usageOf(db: Reader, orgId: string, userId: string, exceptProjectId?: string): Promise<MemberUsage & { cpuHundredths: number }> {
  const rows = await db
    .select({
      id: schema.projects.id,
      cpuCores: schema.projectResourceLimits.cpuCores,
      memoryLimitMb: schema.projectResourceLimits.memoryLimitMb,
    })
    .from(schema.projects)
    .leftJoin(schema.projectResourceLimits, eq(schema.projectResourceLimits.projectId, schema.projects.id))
    .where(and(eq(schema.projects.orgId, orgId), eq(schema.projects.userId, userId)));

  let projects = 0;
  let cpuHundredths = 0;
  let memoryLimitMb = 0;
  let projectsWithoutCpuCeiling = 0;
  let projectsWithoutMemoryCeiling = 0;
  for (const row of rows) {
    if (row.id === exceptProjectId) continue;
    projects += 1;
    if (row.cpuCores === null) projectsWithoutCpuCeiling += 1;
    else cpuHundredths += toHundredths(row.cpuCores);
    if (row.memoryLimitMb === null) projectsWithoutMemoryCeiling += 1;
    else memoryLimitMb += row.memoryLimitMb;
  }
  return {
    projects,
    cpuCores: fromHundredths(cpuHundredths),
    memoryLimitMb,
    projectsWithoutCpuCeiling,
    projectsWithoutMemoryCeiling,
    cpuHundredths,
  };
}

function publicUsage(usage: MemberUsage & { cpuHundredths: number }): MemberUsage {
  const { cpuHundredths, ...rest } = usage;
  void cpuHundredths;
  return rest;
}

/** Refuse ceilings that would take `ownerId` past their budget in `orgId`. Pure reads. */
async function checkWithinBudget(
  db: Reader,
  input: { orgId: string; ownerId: string; projectId: string; next: Ceilings }
): Promise<void> {
  const budget = await budgetRow(db, input.orgId, input.ownerId);
  if (!budget) return;
  const usage = await usageOf(db, input.orgId, input.ownerId, input.projectId);

  if (budget.cpuCores !== null) {
    if (input.next.cpuCores === null) {
      throw new HttpError(409, `Set a CPU limit ${WHERE} first: its owner has a CPU budget in this organization.`, "conflict");
    }
    const total = usage.cpuHundredths + toHundredths(input.next.cpuCores);
    if (total > toHundredths(budget.cpuCores)) {
      throw new HttpError(409, `This would reserve ${fromHundredths(total)} CPU cores, over the owner's budget of ${budget.cpuCores}. Lower a limit ${WHERE}, or ask an organization admin for more.`, "conflict");
    }
  }
  if (budget.memoryLimitMb !== null) {
    if (input.next.memoryLimitMb === null) {
      throw new HttpError(409, `Set a memory limit ${WHERE} first: its owner has a memory budget in this organization.`, "conflict");
    }
    const total = usage.memoryLimitMb + input.next.memoryLimitMb;
    if (total > budget.memoryLimitMb) {
      throw new HttpError(409, `This would reserve ${total} MB of memory, over the owner's budget of ${budget.memoryLimitMb} MB. Lower a limit ${WHERE}, or ask an organization admin for more.`, "conflict");
    }
  }
}

/**
 * Check a project's ceilings, as they would be after the change, against its owner's budget in the
 * project's current organization. A project outside any organization has no budget to meet.
 */
export async function assertProjectWithinBudget(db: Reader, projectId: string, next: Ceilings): Promise<void> {
  const project = await db
    .select({ userId: schema.projects.userId, orgId: schema.projects.orgId })
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId))
    .get();
  if (!project?.orgId) return;
  await checkWithinBudget(db, { orgId: project.orgId, ownerId: project.userId, projectId, next });
}

/** Check a project that is about to move into `toOrgId`, against its owner's budget there. */
export async function assertMoveWithinBudget(
  db: Reader,
  input: { projectId: string; ownerId: string; toOrgId: string; next: Ceilings }
): Promise<void> {
  await checkWithinBudget(db, { orgId: input.toOrgId, ownerId: input.ownerId, projectId: input.projectId, next: input.next });
}

async function stateOf(db: Reader, orgId: string, userId: string): Promise<MemberBudgetState> {
  const row = await budgetRow(db, orgId, userId);
  return {
    budget: row
      ? { cpuCores: row.cpuCores, memoryLimitMb: row.memoryLimitMb, updatedAt: row.updatedAt.toISOString() }
      : { cpuCores: null, memoryLimitMb: null, updatedAt: null },
    usage: publicUsage(await usageOf(db, orgId, userId)),
  };
}

function cpuProblem(value: number): string | null {
  if (!Number.isFinite(value) || value <= 0) return "CPU cores must be greater than 0.";
  if (value > MAX_MEMBER_CPU_CORES) return `CPU cores cannot exceed ${MAX_MEMBER_CPU_CORES}.`;
  if (Math.round(value * 100) / 100 !== value) return "CPU cores may have at most 2 decimal places.";
  return null;
}

function memoryProblem(value: number): string | null {
  if (!Number.isInteger(value)) return "Memory must be a whole number of megabytes.";
  if (value < MIN_MEMBER_MEMORY_LIMIT_MB) return `Memory must be at least ${MIN_MEMBER_MEMORY_LIMIT_MB} MB.`;
  if (value > MAX_MEMBER_MEMORY_LIMIT_MB) return `Memory cannot exceed ${MAX_MEMBER_MEMORY_LIMIT_MB} MB.`;
  return null;
}

export type MemberBudgetPatch = { cpuCores?: number | null; memoryLimitMb?: number | null };

/**
 * Read a member's budget. Owners and admins may read any member's; a member may read their own.
 * Anyone else gets 404 for an organization they are not in.
 */
export async function readMemberBudget(actorId: string, orgId: string, userId: string): Promise<MemberBudgetState> {
  if (actorId !== userId) await assertOrgRole(actorId, orgId, "admin");
  else if ((await orgRoleOf(actorId, orgId)) === null) throw notFound("Organization not found");
  const db = await getDb();
  if ((await orgRoleOf(userId, orgId, db)) === null) throw notFound("Member not found");
  return stateOf(db, orgId, userId);
}

/**
 * Set or clear a member's budget. Owners and admins only. Omitted fields keep their value; null
 * clears one, and clearing both removes the budget. The budget may not be set below what the
 * member's projects already reserve, so the change never starts out in breach.
 */
export async function setMemberBudget(actorId: string, orgId: string, userId: string, input: MemberBudgetPatch): Promise<MemberBudgetState> {
  await assertOrgRole(actorId, orgId, "admin");
  if (input.cpuCores === undefined && input.memoryLimitMb === undefined) {
    throw new HttpError(400, "Send at least one budget to change.", "validation");
  }
  if (input.cpuCores !== undefined && input.cpuCores !== null) {
    const problem = cpuProblem(input.cpuCores);
    if (problem) throw new HttpError(400, problem, "validation");
  }
  if (input.memoryLimitMb !== undefined && input.memoryLimitMb !== null) {
    const problem = memoryProblem(input.memoryLimitMb);
    if (problem) throw new HttpError(400, problem, "validation");
  }

  const db = await getDb();
  if ((await orgRoleOf(userId, orgId, db)) === null) throw notFound("Member not found");

  return db.transaction(async (tx) => {
    const current = await budgetRow(tx, orgId, userId);
    const cpuCores = input.cpuCores !== undefined ? input.cpuCores : (current?.cpuCores ?? null);
    const memoryLimitMb = input.memoryLimitMb !== undefined ? input.memoryLimitMb : (current?.memoryLimitMb ?? null);
    const key = and(eq(schema.orgMemberResourceQuotas.orgId, orgId), eq(schema.orgMemberResourceQuotas.userId, userId));

    if (cpuCores === null && memoryLimitMb === null) {
      await tx.delete(schema.orgMemberResourceQuotas).where(key);
    } else {
      const usage = await usageOf(tx, orgId, userId);
      if (cpuCores !== null && usage.cpuHundredths > toHundredths(cpuCores)) {
        throw new HttpError(409, `Their projects already reserve ${usage.cpuCores} CPU cores, more than this budget. Lower their project limits first.`, "conflict");
      }
      if (memoryLimitMb !== null && usage.memoryLimitMb > memoryLimitMb) {
        throw new HttpError(409, `Their projects already reserve ${usage.memoryLimitMb} MB, more than this budget. Lower their project limits first.`, "conflict");
      }
      const now = new Date();
      await tx
        .insert(schema.orgMemberResourceQuotas)
        .values({ orgId, userId, cpuCores, memoryLimitMb, updatedAt: now })
        .onConflictDoUpdate({
          target: [schema.orgMemberResourceQuotas.orgId, schema.orgMemberResourceQuotas.userId],
          set: { cpuCores, memoryLimitMb, updatedAt: now },
        });
    }

    // Written through the transaction, so a refused change leaves no log line behind.
    await tx.insert(schema.auditLog).values({
      userId: actorId,
      action: "org.member-budget.set",
      target: userId,
      meta: JSON.stringify({ cpuCores, memoryLimitMb }),
      level: "organization",
      orgId,
      at: new Date(),
    });
    return stateOf(tx, orgId, userId);
  });
}
