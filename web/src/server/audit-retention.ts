import { lt, sql } from "drizzle-orm";
import { getDb, schema } from "@/server/db";
import { withMaintenanceLease } from "@/server/maintenance-leases";

/** Audit entries older than this are deleted. Every audit level follows the same window. */
export const AUDIT_KEEP_DAYS = 180;
/** Name used by the API expansion; keep it as an alias of main's retention constant. */
export const AUDIT_RETENTION_DAYS = AUDIT_KEEP_DAYS;

const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH = 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
let lastPruneAttempt = Number.NEGATIVE_INFINITY;

/** Delete old audit entries in bounded batches under the cross-process maintenance lease. */
export async function pruneAuditLog(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - AUDIT_KEEP_DAYS * DAY_MS);
  return (
    (await withMaintenanceLease("audit-log-retention", async () => {
      const db = await getDb();
      let removed = 0;
      for (let i = 0; i < 100; i++) {
        const batch = await db
          .delete(schema.auditLog)
          .where(sql`${schema.auditLog.id} in (select id from ${schema.auditLog} where ${lt(schema.auditLog.at, cutoff)} limit ${BATCH})`)
          .returning({ id: schema.auditLog.id });
        removed += batch.length;
        if (batch.length < BATCH) break;
      }
      return removed;
    })) ?? 0
  );
}

/** Attempt retention at most once per hour, without letting cleanup affect writes. */
export async function maybePruneAuditLog(now = new Date()): Promise<boolean> {
  const attemptAt = now.getTime();
  if (attemptAt - lastPruneAttempt < PRUNE_INTERVAL_MS) return false;

  lastPruneAttempt = attemptAt;
  try {
    await pruneAuditLog(now);
  } catch (err) {
    console.warn("audit retention failed", err instanceof Error ? err.message : err);
  }
  return true;
}

/** Reset the hourly gate between retention tests. */
export function resetAuditRetentionForTests(): void {
  lastPruneAttempt = Number.NEGATIVE_INFINITY;
}