import { eq } from "drizzle-orm";
import { getDb, schema } from "@/server/db";
import { notFound } from "@/server/http";

/** Owner-only helpers return the same 404 for every non-owner. */
export type ProjectRole = "owner";

export function projectReadableBy(userId: string) {
  return eq(schema.projects.userId, userId);
}

export async function getProjectRole(userId: string, projectId: string): Promise<ProjectRole | null> {
  const db = await getDb();
  const project = await db.select({ owner: schema.projects.userId }).from(schema.projects).where(eq(schema.projects.id, projectId)).get();
  return project?.owner === userId ? "owner" : null;
}

export async function requireProjectRole(userId: string, projectId: string, minimum: ProjectRole = "owner") {
  // Unsupported minimums are programmer errors; fail closed.
  if (minimum !== "owner" || (await getProjectRole(userId, projectId)) !== "owner") throw notFound("Project not found");
  return "owner" as const;
}
