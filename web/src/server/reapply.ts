import { and, eq, gte, inArray, isNotNull, ne } from "drizzle-orm";
import { getDb, schema } from "@/server/db";

/**
 * Projects whose server may not be running what the records call current: a later production job started
 * activating and did not finish (failed, was recovered, or was stopped). Their current release can be applied again.
 */
export async function projectsThatMayHaveDiverged(current: Array<{ id: string; projectId: string; createdAt: Date }>): Promise<Set<string>> {
  const db = await getDb();
  const found = new Set<string>();
  for (const release of current) {
    const later = await db.select({ id: schema.deployments.id }).from(schema.deployments).where(and(
      eq(schema.deployments.projectId, release.projectId), eq(schema.deployments.env, "production"),
      inArray(schema.deployments.state, ["error", "canceled"]), isNotNull(schema.deployments.activationStartedAt),
      gte(schema.deployments.createdAt, release.createdAt), ne(schema.deployments.id, release.id),
    )).limit(1).get();
    if (later) found.add(release.projectId);
  }
  return found;
}
