import { and, asc, eq, gt, gte, isNull, lte, or } from "drizzle-orm";
import { getDb, schema } from "@/server/db";
import { announceJobFailure, isMuted } from "@/server/notify";

export const JOB_FAILURE_ALERT_COOLDOWN_MS = 60 * 60 * 1000;

/** How long before the monitor started a run may have ended and still alert: enough to cover a restart. */
export const JOB_FAILURE_ALERT_LOOKBACK_MS = 60 * 60 * 1000;

export type JobFailureAlertCursor = { after: Date | null; since: Date | null };

/** Create an isolated cursor for focused callers and tests. */
export function createJobFailureAlertCursor(after: Date | null = null): JobFailureAlertCursor {
  return { after: after ? new Date(after) : null, since: after ? new Date(after) : null };
}

/** Use a process-start cursor so a monitor restart does not replay old failures. */
const monitorCursor = createJobFailureAlertCursor(new Date());

const jobIdMarker = (jobId: string) => `Job ID=${jobId};`;

/**
 * Record newly failed scheduled runs once. The stable run row ID is also the
 * alert event key; a per-job cooldown prevents repeated failures from creating
 * a row or notification more than once an hour.
 */
export async function evaluateJobFailureAlerts(
  now = new Date(),
  cursor: JobFailureAlertCursor = monitorCursor
): Promise<void> {
  if (cursor.after && now.getTime() <= cursor.after.getTime()) return;

  const db = await getDb();
  // The first read of a journal stores runs from long ago. Those are history, not news.
  const recentEnough = cursor.since
    ? or(
        isNull(schema.scheduledJobRuns.endedAt),
        gte(schema.scheduledJobRuns.endedAt, new Date(cursor.since.getTime() - JOB_FAILURE_ALERT_LOOKBACK_MS))
      )
    : undefined;
  const failures = await db
    .select({
      run: schema.scheduledJobRuns,
      job: schema.scheduledJobs,
      project: schema.projects,
    })
    .from(schema.scheduledJobRuns)
    .innerJoin(schema.scheduledJobs, eq(schema.scheduledJobRuns.jobId, schema.scheduledJobs.id))
    .innerJoin(schema.projects, eq(schema.scheduledJobs.projectId, schema.projects.id))
    .where(cursor.after
      ? and(
          eq(schema.scheduledJobRuns.state, "failed"),
          recentEnough,
          gt(schema.scheduledJobRuns.updatedAt, cursor.after),
          lte(schema.scheduledJobRuns.updatedAt, now)
        )
      : and(
          eq(schema.scheduledJobRuns.state, "failed"),
          lte(schema.scheduledJobRuns.updatedAt, now)
        ))
    .orderBy(asc(schema.scheduledJobRuns.updatedAt), asc(schema.scheduledJobRuns.id));

  for (const { run, job, project } of failures) {
    const eventId = `job-run:${run.id}`;
    const existing = await db
      .select({ id: schema.alertEvents.id })
      .from(schema.alertEvents)
      .where(eq(schema.alertEvents.id, eventId))
      .limit(1);
    if (existing.length) continue;

    const cooldownStart = new Date(run.updatedAt.getTime() - JOB_FAILURE_ALERT_COOLDOWN_MS);
    const recent = await db
      .select({ message: schema.alertEvents.message })
      .from(schema.alertEvents)
      .where(and(
        eq(schema.alertEvents.projectId, project.id),
        eq(schema.alertEvents.type, "job"),
        gt(schema.alertEvents.firedAt, cooldownStart),
        lte(schema.alertEvents.firedAt, run.updatedAt)
      ));
    if (recent.some((event) => event.message.includes(jobIdMarker(job.id)))) continue;

    const exitCode = run.exitCode === null ? "unknown" : String(run.exitCode);
    const message = `Scheduled job "${job.name}" failed with exit code ${exitCode}. ${jobIdMarker(job.id)} Run ID=${run.id}.`;
    const muted = isMuted(project, now);
    const inserted = await db
      .insert(schema.alertEvents)
      .values({
        id: eventId,
        projectId: project.id,
        type: "job",
        message: message.slice(0, 400),
        firedAt: run.updatedAt,
        // A failed run is a completed event, not an open condition to resolve later.
        resolvedAt: run.updatedAt,
        muted,
      })
      .onConflictDoNothing()
      .returning({ id: schema.alertEvents.id });
    if (!inserted.length || muted) continue;

    await announceJobFailure(project, eventId, message);
  }

  cursor.after = new Date(now);
}
