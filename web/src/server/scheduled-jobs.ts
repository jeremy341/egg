import { and, asc, desc, eq, isNull, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { describeSchedule, isTimeZone, nextRun, parseSchedule, parseTimeZone, ScheduleError, TimeZoneError, toOnCalendar } from "@/lib/cron-schedule";
import { audit } from "@/server/audit";
import { config } from "@/server/config";
import { newId } from "@/server/crypto";
import { getDb, schema, withLockRetry } from "@/server/db";
import { DEFAULT_UNIT_DIR, currentLink, serverDiscriminator } from "@/server/deploy/layout";
import { withMaintenanceLease } from "@/server/maintenance-leases";
import {
  JOB_NAME,
  JOB_RUN_CHANGED_EXIT,
  JOB_RUN_FINISHED_EXIT,
  JOB_RUN_ID,
  JOB_TIMEOUT_SECONDS,
  NOT_INSTALLED_EXIT,
  NO_RELEASE_EXIT,
  TIME_ZONE_UNSUPPORTED_EXIT,
  cancelJobRun as cancelRemoteJobRun,
  dockerJobCommand,
  installJob,
  jobRunEvents,
  jobRunLogs,
  jobServiceFile,
  jobStatus,
  jobTimerFile,
  jobUnits,
  removeJob,
  runJobNow,
} from "@/server/deploy/jobs-remote";
import { journalTail, NOT_OURS_EXIT } from "@/server/deploy/remote";
import { HttpError, notFound } from "@/server/http";
import { getProjectForUser, type ProjectRow } from "@/server/projects";
import { getServerForUser, withServerSession } from "@/server/servers";
import { SshError, type NestSession } from "@/server/ssh/connection";
import { probeSession } from "@/server/ssh/probe";

/** Schedule ordered commands in systemd and synchronize activations into a bounded run history. */

export const MAX_JOBS_PER_PROJECT = 5;
export const MAX_JOB_RUN_HISTORY = 100;
const MAX_JOB_RUN_EVENTS = MAX_JOB_RUN_HISTORY * 2 + 20;
const MAX_JOB_RUN_LOG_LINES = 120;
const MAX_JOB_RUN_LOG_OUTPUT_BYTES = 256 * 1024;
const MAX_JOB_RUN_EVENT_OUTPUT_BYTES = 128 * 1024;

const NO_CONTROL = /^[^\u0000-\u001f\u007f\u0085\u2028\u2029]*$/;
const jobCommand = z
  .string()
  .trim()
  .min(1, "Enter a command.")
  .max(500, "Keep each command under 500 characters. Put longer scripts in a file in your repository.")
  .regex(NO_CONTROL, "Each command must be a single line.");
const jobStepsSchema = z.array(jobCommand).min(1, "Add at least one command step.").max(20, "A job can have at most 20 command steps.");

const jobShape = z.object({
  name: z
    .string()
    .trim()
    .regex(JOB_NAME, "Use letters, numbers, spaces, dots, dashes and underscores, up to 60 characters."),
  schedule: z.string().trim().min(1).max(100),
  command: jobCommand.optional(),
  steps: jobStepsSchema.optional(),
  timeZone: z.string().trim().min(1).max(100).refine(isTimeZone, "Use a named IANA time zone, such as UTC or Europe/Berlin.").default("UTC"),
  enabled: z.boolean().optional(),
});

function rejectCommandAndSteps(value: { command?: string; steps?: string[] }, ctx: z.RefinementCtx) {
  if (value.command !== undefined && value.steps !== undefined) {
    ctx.addIssue({ code: "custom", path: ["steps"], message: "Send command or steps, not both." });
  }
}

export const jobInput = jobShape.superRefine((value, ctx) => {
  rejectCommandAndSteps(value, ctx);
  if (value.command === undefined && value.steps === undefined) {
    ctx.addIssue({ code: "custom", path: ["steps"], message: "Send a command or at least one step." });
  }
});

export const jobPatch = jobShape.partial().superRefine(rejectCommandAndSteps);

export type JobView = {
  id: string;
  name: string;
  schedule: string;
  /** The IANA time zone used by the schedule. */
  timeZone: string;
  /** The schedule in words, interpreted in timeZone. */
  description: string;
  /** Legacy one-command representation; for multi-step jobs this is the first step. */
  command: string;
  /** Commands executed in order by the same systemd service activation. */
  steps: string[];
  enabled: boolean;
  /** The next time it should run, or null when paused. */
  nextRunAt: string | null;
  timeoutSeconds: number;
};

type JobRow = typeof schema.scheduledJobs.$inferSelect;
type JobRunRow = typeof schema.scheduledJobRuns.$inferSelect;
export type JobRunState = "running" | "cancelling" | "succeeded" | "failed" | "cancelled" | "unknown";

export type JobRunView = {
  /** systemd's 128-bit InvocationID, shared by timer and manual activations. */
  runId: string;
  state: JobRunState;
  startedAt: string | null;
  endedAt: string | null;
  exitCode: number | null;
  exitStatus: string | null;
  /** False means the saved database snapshot is returned while the container could not be refreshed. */
  refreshed: boolean;
};

export function jobView(row: JobRow, now = new Date()): JobView {
  let description = row.schedule;
  let next: Date | null = null;
  const steps = jobSteps(row);
  try {
    const s = parseSchedule(row.schedule);
    const timeZone = parseTimeZone(row.timeZone || "UTC");
    description = describeSchedule(s, timeZone);
    next = row.enabled ? nextRun(s, now, timeZone) : null;
  } catch {
    // A stored schedule that no longer parses is shown as it is rather than hiding the job.
  }
  return {
    id: row.id,
    name: row.name,
    schedule: row.schedule,
    timeZone: row.timeZone || "UTC",
    description,
    command: steps[0] ?? row.command,
    steps,
    enabled: row.enabled,
    nextRunAt: next ? next.toISOString() : null,
    timeoutSeconds: JOB_TIMEOUT_SECONDS,
  };
}

function scheduleOrThrow(text: string) {
  try {
    return parseSchedule(text);
  } catch (err) {
    if (err instanceof ScheduleError) throw new HttpError(400, err.message, "validation");
    throw err;
  }
}

function timeZoneOrThrow(text: string) {
  try {
    return parseTimeZone(text);
  } catch (err) {
    if (err instanceof TimeZoneError) throw new HttpError(400, err.message, "validation");
    throw err;
  }
}

function jobSteps(row: { command: string; steps: string }): string[] {
  try {
    const parsed: unknown = JSON.parse(row.steps);
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((step) => typeof step === "string")) {
      return parsed;
    }
  } catch {
    // Rows created before ordered steps have an empty default; malformed data
    // also falls back to the original command instead of hiding the job.
  }
  return [row.command];
}

function unitDir() {
  return config().UNIT_DIR || DEFAULT_UNIT_DIR;
}

function upstream(err: SshError): HttpError {
  switch (err.kind) {
    case "timeout":
      return new HttpError(504, "Your container did not answer in time. It may be stopped or starting; try again in a minute.", "upstream");
    case "auth":
      return new HttpError(502, "Nest rejected the server's key.", "upstream");
    case "host-key":
      return new HttpError(502, "The server's host key changed, so nothing was sent. Reconnect the server if you expected this.", "upstream");
    default:
      return new HttpError(502, "Could not reach your container. Try again in a minute.", "upstream");
  }
}

async function onContainer<T>(
  userId: string,
  projectId: string,
  fn: (ctx: { project: ProjectRow; session: NestSession; scope: string }) => Promise<T>
): Promise<T> {
  const project = await getProjectForUser(userId, projectId);
  const server = await getServerForUser(userId, project.serverId);
  try {
    return await withServerSession(server, (session) => fn({ project, session, scope: serverDiscriminator(server.id) }));
  } catch (err) {
    if (err instanceof SshError) throw upstream(err);
    throw err;
  }
}

/** Serialize remote changes per job in this process; database compare-and-swap protects other workers. */
const jobLocks = new Map<string, Promise<void>>();

async function withJobLock<T>(jobId: string, run: () => Promise<T>): Promise<T> {
  const previous = jobLocks.get(jobId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => gate);
  jobLocks.set(jobId, chained);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (jobLocks.get(jobId) === chained) jobLocks.delete(jobId);
  }
}

/** Whether an install reached the container, so a failure may have left part of it there. */
type InstallAttempt = { sent: boolean };

/** Install refusals that come before anything is written. */
const NOTHING_WRITTEN = new Set(["not_deployed", "not_ours", "unsupported_time_zone"]);

function mayHaveWritten(attempt: InstallAttempt, err: unknown) {
  return attempt.sent && !(err instanceof HttpError && NOTHING_WRITTEN.has(err.code));
}

/** The original failure, plus what the failed undo leaves for the user to deal with. */
function notUndone(err: unknown, note: string) {
  return err instanceof HttpError
    ? new HttpError(err.status, `${err.message} ${note}`, err.code)
    : new HttpError(500, `The job could not be saved. ${note}`, "internal");
}

/** Undo of a remote change whose database commit did not land. False when the units may still be there. */
async function removeRemote(userId: string, projectId: string, jobId: string): Promise<boolean> {
  try {
    return await onContainer(userId, projectId, async ({ project, session, scope }) =>
      (await session.script(removeJob({ slug: project.slug, jobId, unitDir: unitDir(), scope }), { timeoutMs: 60_000 })).code === 0
    );
  } catch {
    return false;
  }
}

async function getJob(projectId: string, jobId: string): Promise<JobRow> {
  const db = await getDb();
  const row = await db
    .select()
    .from(schema.scheduledJobs)
    .where(and(eq(schema.scheduledJobs.id, jobId), eq(schema.scheduledJobs.projectId, projectId)))
    .get();
  if (!row) throw notFound("Job not found");
  return row;
}

export async function listJobs(userId: string, projectId: string): Promise<JobView[]> {
  const project = await getProjectForUser(userId, projectId);
  return jobViews(project.id);
}

export async function jobViews(projectId: string, now = new Date()): Promise<JobView[]> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(schema.scheduledJobs)
    .where(eq(schema.scheduledJobs.projectId, projectId))
    .orderBy(asc(schema.scheduledJobs.createdAt));
  return rows.map((r) => jobView(r, now));
}

export function jobRunView(row: JobRunRow, refreshed = true): JobRunView {
  return {
    runId: row.invocationId,
    state: !refreshed && (row.state === "running" || row.state === "cancelling") ? "unknown" : row.state,
    startedAt: row.startedAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
    exitCode: row.exitCode,
    exitStatus: row.exitStatus,
    refreshed,
  };
}

type ParsedRun = {
  invocationId: string;
  startedAt: Date | null;
  endedAt: Date | null;
  serviceResult: string | null;
  exitCode: number | null;
  exitStatus: string | null;
  currentActive: boolean;
  currentResult: string | null;
  currentExitStatus: string | null;
};

type ParsedRunSnapshot = {
  currentId: string | null;
  identitySupported: boolean;
  journalMarkersInstalled: boolean;
  runs: Map<string, ParsedRun>;
};

function parsedRun(runs: Map<string, ParsedRun>, invocationId: string): ParsedRun {
  let run = runs.get(invocationId);
  if (!run) {
    run = {
      invocationId,
      startedAt: null,
      endedAt: null,
      serviceResult: null,
      exitCode: null,
      exitStatus: null,
      currentActive: false,
      currentResult: null,
      currentExitStatus: null,
    };
    runs.set(invocationId, run);
  }
  return run;
}

/** Parse only validated systemd invocation IDs and the fixed lifecycle marker formats. */
export function parseJobRunSnapshot(output: string): ParsedRunSnapshot {
  const runs = new Map<string, ParsedRun>();
  let currentId: string | null = null;
  let identitySupported = false;
  let journalMarkersInstalled = false;
  for (const line of output.split(/\r?\n/)) {
    if (line === "CAPABILITY|true") {
      identitySupported = true;
      continue;
    }
    if (line === "MARKERS|true") {
      journalMarkersInstalled = true;
      continue;
    }
    if (line.startsWith("CURRENT|")) {
      const [, active, id, result, status] = line.split("|");
      if (!id || !JOB_RUN_ID.test(id)) continue;
      currentId = id;
      const run = parsedRun(runs, id);
      run.currentActive = active === "active" || active === "activating";
      run.currentResult = /^[a-z-]{1,32}$/.test(result ?? "") ? result : null;
      run.currentExitStatus = /^\d{1,3}$/.test(status ?? "") ? status : null;
      continue;
    }

    const markerAt = line.indexOf("EGG_JOB_RUN_");
    if (markerAt < 0) continue;
    const timestamp = /^\s*(\d{9,}(?:\.\d{1,6})?)\s/.exec(line)?.[1];
    const epochMs = timestamp === undefined ? NaN : Number(timestamp) * 1000;
    const occurredAt = Number.isFinite(epochMs) && epochMs > 0 && epochMs <= Date.now() + 24 * 60 * 60 * 1000
      ? new Date(Math.trunc(epochMs))
      : null;
    const message = line.slice(markerAt).trim();
    const started = /^EGG_JOB_RUN_START:([0-9a-f]{32})$/.exec(message);
    if (started && JOB_RUN_ID.test(started[1])) {
      const run = parsedRun(runs, started[1]);
      if (occurredAt && (!run.startedAt || occurredAt < run.startedAt)) run.startedAt = occurredAt;
      continue;
    }
    const ended = /^EGG_JOB_RUN_END:([0-9a-f]{32}):([a-z-]{1,32}):([a-z-]{0,16}):([A-Za-z0-9._-]{0,32})$/.exec(message);
    if (!ended || !JOB_RUN_ID.test(ended[1])) continue;
    const run = parsedRun(runs, ended[1]);
    if (occurredAt && (!run.endedAt || occurredAt > run.endedAt)) run.endedAt = occurredAt;
    run.serviceResult = ended[2];
    run.exitCode = ended[3] === "exited" && /^\d{1,3}$/.test(ended[4]) ? Number(ended[4]) : null;
    run.exitStatus = ended[4] || null;
  }
  return { currentId, identitySupported, journalMarkersInstalled, runs };
}

function stateForRun(run: ParsedRun, cancelRequestedAt: Date | null): JobRunState {
  if (run.currentActive) return cancelRequestedAt ? "cancelling" : "running";
  const result = run.serviceResult ?? run.currentResult;
  if (result === "success") return "succeeded";
  if (result) {
    if (
      cancelRequestedAt &&
      run.endedAt &&
      run.endedAt.getTime() >= cancelRequestedAt.getTime() &&
      result === "signal" &&
      ["TERM", "KILL", "INT", "HUP"].includes(run.exitStatus ?? "")
    ) return "cancelled";
    return "failed";
  }
  return cancelRequestedAt ? "cancelling" : "unknown";
}

function runExitCode(run: ParsedRun): number | null {
  if (run.exitCode !== null) return run.exitCode;
  if (run.currentResult === "success") return 0;
  if (run.currentResult && run.currentResult !== "success" && run.currentExitStatus !== null) {
    return Number(run.currentExitStatus);
  }
  return null;
}

/** Persist only systemd or activation-marker IDs; a missing end marker after restart stays unknown. */
async function storeJobRunSnapshot(jobId: string, snapshot: ParsedRunSnapshot) {
  const db = await getDb();
  const now = new Date();
  await withLockRetry(() => db.transaction(async (tx) => {
  const existing = await tx.select().from(schema.scheduledJobRuns).where(eq(schema.scheduledJobRuns.jobId, jobId));
  const existingByRun = new Map(existing.map((row) => [row.invocationId, row]));
  const records = [...snapshot.runs.values()];
  for (const run of records) {
    const old = existingByRun.get(run.invocationId);
    const cancelAt = old?.cancelRequestedAt ?? null;
    const runState = stateForRun(run, cancelAt);
    const exitCode = runExitCode(run);
    const exitStatus = run.exitStatus ?? run.currentExitStatus ?? null;
    const id = `${jobId}:${run.invocationId}`;
    // updatedAt is when the outcome was first seen, which failure alerts go by, so reading the same
    // journal again must not move it.
    const kept = old?.state === "cancelled" || runState === "cancelled"
      ? "cancelled"
      : old?.state === "succeeded" || old?.state === "failed" ? old.state : runState;
    const updatedAt = old && kept === old.state ? old.updatedAt : now;

    await tx.insert(schema.scheduledJobRuns).values({
      id,
      jobId,
      invocationId: run.invocationId,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      state: runState,
      exitCode,
      exitStatus,
      cancelRequestedAt: cancelAt,
      createdAt: now,
      updatedAt: now,
    }).onConflictDoUpdate({
      target: schema.scheduledJobRuns.id,
      set: {
        startedAt: sql`coalesce(${schema.scheduledJobRuns.startedAt}, excluded.started_at)`,
        endedAt: sql`coalesce(excluded.ended_at, ${schema.scheduledJobRuns.endedAt})`,
        state: sql`case
          when excluded.state = 'cancelled' or ${schema.scheduledJobRuns.state} = 'cancelled' then 'cancelled'
          when ${schema.scheduledJobRuns.state} in ('succeeded', 'failed') then ${schema.scheduledJobRuns.state}
          when excluded.state in ('succeeded', 'failed') then excluded.state
          else excluded.state
        end`,
        exitCode: sql`case
          when excluded.state = 'cancelled' then excluded.exit_code
          when ${schema.scheduledJobRuns.state} in ('succeeded', 'failed', 'cancelled') then ${schema.scheduledJobRuns.exitCode}
          when excluded.state in ('succeeded', 'failed') then excluded.exit_code
          else ${schema.scheduledJobRuns.exitCode}
        end`,
        exitStatus: sql`case
          when excluded.state = 'cancelled' then excluded.exit_status
          when ${schema.scheduledJobRuns.state} in ('succeeded', 'failed', 'cancelled') then ${schema.scheduledJobRuns.exitStatus}
          when excluded.state in ('succeeded', 'failed') then excluded.exit_status
          else ${schema.scheduledJobRuns.exitStatus}
        end`,
        updatedAt,
      },
    });
    existingByRun.set(run.invocationId, {
      id,
      jobId,
      invocationId: run.invocationId,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      state: runState,
      exitCode,
      exitStatus,
      cancelRequestedAt: cancelAt,
      createdAt: old?.createdAt ?? now,
      updatedAt,
    });
  }

  // If the service now reports another InvocationID (or none after a restart),
  // a formerly running row is no longer live. Without its end marker the outcome
  // is unknown, not a guessed success or failure.
  for (const row of existing) {
    if ((row.state === "running" || row.state === "cancelling") && row.invocationId !== snapshot.currentId) {
      const observed = snapshot.runs.get(row.invocationId);
      if (observed && (observed.endedAt || observed.currentResult)) continue;
      await tx.update(schema.scheduledJobRuns)
        .set({ state: "unknown", updatedAt: now })
        .where(and(eq(schema.scheduledJobRuns.id, row.id), eq(schema.scheduledJobRuns.state, row.state)));
    }
  }

  // Keep the database bounded even if the remote journal has a long retention window.
  const keep = tx.select({ id: schema.scheduledJobRuns.id })
    .from(schema.scheduledJobRuns)
    .where(eq(schema.scheduledJobRuns.jobId, jobId))
    .orderBy(desc(sql`coalesce(${schema.scheduledJobRuns.startedAt}, ${schema.scheduledJobRuns.createdAt})`), desc(schema.scheduledJobRuns.createdAt))
    .limit(MAX_JOB_RUN_HISTORY);
  await tx.delete(schema.scheduledJobRuns).where(and(
    eq(schema.scheduledJobRuns.jobId, jobId),
    notInArray(schema.scheduledJobRuns.id, keep)
  ));
  }));
}

function storedRunId(jobId: string, runId: string) {
  if (!JOB_RUN_ID.test(runId)) throw new HttpError(400, "A run id must be a systemd invocation id.", "validation");
  return `${jobId}:${runId}`;
}

async function storedJobRun(jobId: string, runId: string): Promise<JobRunRow | undefined> {
  const db = await getDb();
  return db.select().from(schema.scheduledJobRuns)
    .where(and(eq(schema.scheduledJobRuns.jobId, jobId), eq(schema.scheduledJobRuns.invocationId, runId)))
    .get();
}

async function readJobRunSnapshot(session: NestSession, slug: string, jobId: string, scope: string) {
  const res = await session.script(
    jobRunEvents({ slug, jobId, unitDir: unitDir(), scope, maxEvents: MAX_JOB_RUN_EVENTS }),
    { timeoutMs: 30_000, maxOutputBytes: MAX_JOB_RUN_EVENT_OUTPUT_BYTES }
  );
  if (res.code !== 0) throw new HttpError(502, "Could not read the scheduled job's run history.", "upstream");
  return parseJobRunSnapshot(res.stdout);
}

async function syncJobRunHistory(userId: string, projectId: string, jobId: string) {
  const project = await getProjectForUser(userId, projectId);
  await getJob(project.id, jobId);
  const snapshot = await onContainer(userId, project.id, ({ project: p, session, scope }) =>
    readJobRunSnapshot(session, p.slug, jobId, scope)
  );
  await storeJobRunSnapshot(jobId, snapshot);
  return snapshot;
}

/**
 * Store the run history of every job on one server, over a session that is already open. A timer starts a job
 * with nobody watching, so without this its failure is never recorded and never alerts.
 */
export async function syncServerJobRuns(session: NestSession, serverId: string, onError?: (err: unknown) => void) {
  const db = await getDb();
  const jobs = await db
    .select({ id: schema.scheduledJobs.id, slug: schema.projects.slug })
    .from(schema.scheduledJobs)
    .innerJoin(schema.projects, eq(schema.scheduledJobs.projectId, schema.projects.id))
    .where(and(
      eq(schema.projects.serverId, serverId),
      // A paused job can still have a run that was started by hand and has not finished yet.
      or(
        eq(schema.scheduledJobs.enabled, true),
        sql`exists (select 1 from scheduled_job_runs r where r.job_id = ${schema.scheduledJobs.id} and r.state in ('running', 'cancelling'))`
      )
    ));
  for (const job of jobs) {
    try {
      await storeJobRunSnapshot(job.id, await readJobRunSnapshot(session, job.slug, job.id, serverDiscriminator(serverId)));
    } catch (err) {
      onError?.(err);
    }
  }
}

/** Recent real systemd activations, synchronized from the job's bounded journal marker window. */
export async function fetchJobRuns(userId: string, projectId: string, jobId: string, limit = MAX_JOB_RUN_HISTORY): Promise<JobRunView[]> {
  return (await fetchJobRunHistory(userId, projectId, jobId, limit)).runs;
}

/** Includes an explicit support bit so older systemd hosts are not mistaken for jobs that never ran. */
export async function fetchJobRunHistory(
  userId: string,
  projectId: string,
  jobId: string,
  limit = MAX_JOB_RUN_HISTORY
): Promise<{ invocationIdsSupported: boolean | null; journalMarkersInstalled: boolean | null; refreshed: boolean; runs: JobRunView[] }> {
  const boundedLimit = Math.max(1, Math.min(Math.floor(limit), MAX_JOB_RUN_HISTORY));
  let snapshot: ParsedRunSnapshot | null = null;
  let refreshError: unknown;
  try {
    snapshot = await syncJobRunHistory(userId, projectId, jobId);
  } catch (err) {
    if (!(err instanceof HttpError) || (err.status !== 502 && err.status !== 504)) throw err;
    refreshError = err;
  }
  const db = await getDb();
  const rows = await db.select().from(schema.scheduledJobRuns)
    .where(eq(schema.scheduledJobRuns.jobId, jobId))
    .orderBy(desc(sql`coalesce(${schema.scheduledJobRuns.startedAt}, ${schema.scheduledJobRuns.createdAt})`), desc(schema.scheduledJobRuns.createdAt))
    .limit(boundedLimit);
  if (refreshError && rows.length === 0) throw refreshError;
  return {
    invocationIdsSupported: snapshot?.identitySupported ?? null,
    journalMarkersInstalled: snapshot?.journalMarkersInstalled ?? null,
    refreshed: !refreshError,
    runs: rows.map((row) => jobRunView(row, !refreshError)),
  };
}

/** Read one stored invocation after refreshing its systemd state and terminal marker. */
export async function fetchJobRun(userId: string, projectId: string, jobId: string, runId: string): Promise<JobRunView> {
  storedRunId(jobId, runId);
  const project = await getProjectForUser(userId, projectId);
  await getJob(project.id, jobId);
  const before = await storedJobRun(jobId, runId);
  let refreshed = true;
  try {
    await syncJobRunHistory(userId, project.id, jobId);
  } catch (err) {
    if (!before || !(err instanceof HttpError) || (err.status !== 502 && err.status !== 504)) throw err;
    refreshed = false;
  }
  const row = await storedJobRun(jobId, runId) ?? (refreshed ? undefined : before);
  if (!row) throw notFound("Job run not found");
  return jobRunView(row, refreshed);
}

/** The units a project's jobs own on the container, for removing them with the project. */
export async function jobUnitNames(projectId: string, slug: string, scope?: string): Promise<string[]> {
  const db = await getDb();
  const rows = await db
    .select({ id: schema.scheduledJobs.id })
    .from(schema.scheduledJobs)
    .where(eq(schema.scheduledJobs.projectId, projectId));
  return rows.flatMap((r) => {
    const u = jobUnits(slug, r.id, scope);
    return [u.timer, u.service];
  });
}

/** Write the job's units to the container and arm (or pause) its timer. */
async function install(
  userId: string,
  projectId: string,
  row: { id: string; name: string; schedule: string; command: string; steps: string; timeZone: string; enabled: boolean },
  attempt: InstallAttempt = { sent: false }
) {
  const schedule = scheduleOrThrow(row.schedule);
  const timeZone = timeZoneOrThrow(row.timeZone || "UTC");
  const steps = jobSteps(row);
  await onContainer(userId, projectId, async ({ project, session, scope }) => {
    // Only the unit files need the home folder; other actions skip that round trip.
    const { home } = await probeSession(session);
    attempt.sent = true;
    const res = await session.script(
      installJob({
        home,
        slug: project.slug,
        jobId: row.id,
        unitDir: unitDir(),
        scope,
        serviceFile: jobServiceFile({
          slug: project.slug,
          jobId: row.id,
          name: row.name,
          home,
          scope,
          // A job of a container project runs inside its running container; a native project's
          // job runs in the release folder as before.
          steps: steps.map((command) => project.deploymentMode === "native"
            ? command
            : dockerJobCommand({ slug: project.slug, containerPort: project.containerPort ?? 3000, command, scope })),
          pathPrefix: project.deploymentMode === "native" && project.runtime === "python" ? `${currentLink(home, project.slug)}/.venv/bin` : undefined,
        }),
        timerFile: jobTimerFile({ slug: project.slug, jobId: row.id, name: row.name, schedule, timeZone, scope }),
        calendar: toOnCalendar(schedule, timeZone),
        timeZone,
        enabled: row.enabled,
      }),
      { timeoutMs: 60_000 }
    );
    if (res.code === NO_RELEASE_EXIT) {
      throw new HttpError(409, "Deploy the project once first. A job runs inside the current release, and there is none yet.", "not_deployed");
    }
    if (res.code === NOT_OURS_EXIT) {
      throw new HttpError(409, "A service with that name already exists on your container and was not made by Egg, so it was left alone.", "not_ours");
    }
    if (res.code === TIME_ZONE_UNSUPPORTED_EXIT) {
      throw new HttpError(
        409,
        `Systemd could not validate time zone ${timeZone}. Update systemd or install its time-zone data, then retry. The job was not saved.`,
        "unsupported_time_zone"
      );
    }
    if (res.code !== 0) {
      const detail = res.stderr.trim().split(/\r?\n/).pop()?.trim().slice(0, 200);
      throw new HttpError(502, `Could not set the job up on your container${detail ? `: ${detail}` : "."}`, "upstream");
    }
  });
}

export async function createJob(
  userId: string,
  projectId: string,
  raw: unknown,
  auditMeta: { via?: "api"; token?: string } = {}
): Promise<JobView> {
  const input = jobInput.parse(raw);
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  const existing = await db
    .select({ id: schema.scheduledJobs.id })
    .from(schema.scheduledJobs)
    .where(eq(schema.scheduledJobs.projectId, project.id));
  if (existing.length >= MAX_JOBS_PER_PROJECT) {
    throw new HttpError(409, `A project can have ${MAX_JOBS_PER_PROJECT} jobs. Remove one to add another.`, "limit");
  }
  const schedule = scheduleOrThrow(input.schedule);
  const timeZone = timeZoneOrThrow(input.timeZone ?? "UTC");
  const steps = input.steps ?? (input.command === undefined ? [] : [input.command]);
  const now = new Date();
  const row: JobRow = {
    id: newId(),
    projectId: project.id,
    name: input.name,
    schedule: schedule.expression,
    command: steps[0]!,
    steps: input.steps === undefined ? "[]" : JSON.stringify(steps),
    timeZone,
    enabled: input.enabled ?? true,
    createdAt: now,
    updatedAt: now,
  };
  const attempt = { sent: false };
  try {
    await install(userId, project.id, row, attempt);
    // The cap was checked before the slow remote install, so another create that ran
    // in the meantime could have used the last slot. Recheck and insert in one write
    // transaction, and only succeed if the insert actually changed a row. Busy errors
    // from a competing create are retried so the caller gets the real cap error.
    await withLockRetry(() =>
      db.transaction(async (tx) => {
        const rows = await tx
          .select({ id: schema.scheduledJobs.id })
          .from(schema.scheduledJobs)
          .where(eq(schema.scheduledJobs.projectId, project.id));
        if (rows.length >= MAX_JOBS_PER_PROJECT) {
          throw new HttpError(409, `A project can have ${MAX_JOBS_PER_PROJECT} jobs. Remove one to add another.`, "limit");
        }
        const inserted = await tx.insert(schema.scheduledJobs).values(row).returning({ id: schema.scheduledJobs.id });
        if (inserted.length === 0) {
          throw new HttpError(409, `A project can have ${MAX_JOBS_PER_PROJECT} jobs. Remove one to add another.`, "limit");
        }
      })
    );
  } catch (err) {
    // Do not leave a timer on the container that the dashboard does not know about.
    if (mayHaveWritten(attempt, err) && !(await removeRemote(userId, project.id, row.id))) {
      const { service, timer } = jobUnits(project.slug, row.id, serverDiscriminator(project.serverId));
      throw notUndone(err, `Egg could not remove what it had set up on your container. Remove ${timer} and ${service} there by hand.`);
    }
    throw err;
  }
  await audit(userId, "job.create", project.id, { job: row.id, schedule: row.schedule, ...auditMeta });
  return jobView(row);
}

export async function updateJob(
  userId: string,
  projectId: string,
  jobId: string,
  raw: unknown,
  auditMeta: { via?: "api"; token?: string } = {}
): Promise<JobView> {
  const patch = jobPatch.parse(raw);
  const project = await getProjectForUser(userId, projectId);
  return withJobLock(jobId, async () => {
    const current = await getJob(project.id, jobId);
    const next = {
      ...current,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.schedule !== undefined ? { schedule: scheduleOrThrow(patch.schedule).expression } : {}),
      ...(patch.timeZone !== undefined ? { timeZone: timeZoneOrThrow(patch.timeZone) } : {}),
      ...(patch.steps !== undefined
        ? { command: patch.steps[0]!, steps: JSON.stringify(patch.steps) }
        : patch.command !== undefined
          ? { command: patch.command, steps: "[]" }
          : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      updatedAt: new Date(),
    };
    const db = await getDb();
    const attempt = { sent: false };
    let changed: { id: string }[];
    try {
      await install(userId, project.id, next, attempt);
      // The database transition is the commit point. Compare both the id and the
      // version we read, and require a row back: an update that matches nothing means
      // the job changed or disappeared while the slow install was running.
      changed = await db
        .update(schema.scheduledJobs)
        .set({ name: next.name, schedule: next.schedule, command: next.command, steps: next.steps, timeZone: next.timeZone, enabled: next.enabled, updatedAt: next.updatedAt })
        .where(
          and(
            eq(schema.scheduledJobs.id, current.id),
            eq(schema.scheduledJobs.updatedAt, current.updatedAt)
          )
        )
        .returning({ id: schema.scheduledJobs.id });
    } catch (err) {
      if (mayHaveWritten(attempt, err) && !(await restoreRemoteToRow(userId, project.id, db, current.id))) {
        throw notUndone(err, NOT_RESTORED);
      }
      throw err;
    }
    if (changed.length === 0) {
      const conflict = new HttpError(409, "This job changed while it was being saved. Reload and try again.", "conflict");
      throw (await restoreRemoteToRow(userId, project.id, db, current.id)) ? conflict : notUndone(conflict, NOT_RESTORED);
    }
    await audit(userId, "job.update", project.id, { job: current.id, enabled: next.enabled, ...auditMeta });
    return jobView(next);
  });
}

const NOT_RESTORED = "Egg could not put the previous settings back on your container. Save the job again once it can be reached.";

/** After a failed save, reload the current row before restoring units so concurrent edits are not lost. */
async function restoreRemoteToRow(
  userId: string,
  projectId: string,
  db: Awaited<ReturnType<typeof getDb>>,
  jobId: string
): Promise<boolean> {
  try {
    const authoritative = await db
      .select()
      .from(schema.scheduledJobs)
      .where(eq(schema.scheduledJobs.id, jobId))
      .get();
    if (!authoritative) return await removeRemote(userId, projectId, jobId);
    await install(userId, projectId, authoritative);
    return true;
  } catch {
    return false;
  }
}

export async function deleteJob(userId: string, projectId: string, jobId: string, confirmName?: string) {
  const project = await getProjectForUser(userId, projectId);
  await withJobLock(jobId, async () => {
    const current = await getJob(project.id, jobId);
    if (confirmName !== undefined && confirmName !== current.name) throw new HttpError(400, "Type the exact job name to confirm.", "confirmation_failed");
    await onContainer(userId, project.id, async ({ project: p, session, scope }) => {
      const res = await session.script(removeJob({ slug: p.slug, jobId: current.id, unitDir: unitDir(), scope }), { timeoutMs: 60_000 });
      if (res.code !== 0) throw new HttpError(502, "Could not remove the job from your container.", "upstream");
    });
    const db = await getDb();
    // Only a row that is still the version we removed may be deleted. If another
    // writer changed it during the remote call, undo the removal instead of losing
    // the row while leaving its units off the container.
    const removed = await db
      .delete(schema.scheduledJobs)
      .where(
        and(
          eq(schema.scheduledJobs.id, current.id),
          eq(schema.scheduledJobs.updatedAt, current.updatedAt)
        )
      )
      .returning({ id: schema.scheduledJobs.id });
    if (removed.length === 0) {
      const conflict = new HttpError(409, "This job changed while it was being removed. Reload and try again.", "conflict");
      throw (await restoreRemoteToRow(userId, project.id, db, current.id)) ? conflict : notUndone(conflict, NOT_RESTORED);
    }
    await audit(userId, "job.delete", project.id, { job: current.id });
  });
}

async function storeStartedJobRun(jobId: string, runId: string, state: JobRunState, exitCode: number | null, exitStatus: string | null) {
  const db = await getDb();
  const now = new Date();
  const id = `${jobId}:${runId}`;
  await withLockRetry(() => db.transaction(async (tx) => {
    await tx.insert(schema.scheduledJobRuns).values({
      id,
      jobId,
      invocationId: runId,
      startedAt: null,
      endedAt: null,
      state,
      exitCode,
      exitStatus,
      cancelRequestedAt: null,
      createdAt: now,
      updatedAt: now,
    }).onConflictDoUpdate({
      target: schema.scheduledJobRuns.id,
      set: {
        state: sql`case
          when ${schema.scheduledJobRuns.state} in ('succeeded', 'failed', 'cancelled') then ${schema.scheduledJobRuns.state}
          else excluded.state
        end`,
        exitCode: sql`case
          when ${schema.scheduledJobRuns.state} in ('succeeded', 'failed', 'cancelled') then ${schema.scheduledJobRuns.exitCode}
          else excluded.exit_code
        end`,
        exitStatus: sql`case
          when ${schema.scheduledJobRuns.state} in ('succeeded', 'failed', 'cancelled') then ${schema.scheduledJobRuns.exitStatus}
          else excluded.exit_status
        end`,
        updatedAt: now,
      },
    });
    const keep = tx.select({ id: schema.scheduledJobRuns.id })
      .from(schema.scheduledJobRuns)
      .where(eq(schema.scheduledJobRuns.jobId, jobId))
      .orderBy(desc(sql`coalesce(${schema.scheduledJobRuns.startedAt}, ${schema.scheduledJobRuns.createdAt})`), desc(schema.scheduledJobRuns.createdAt))
      .limit(MAX_JOB_RUN_HISTORY);
    await tx.delete(schema.scheduledJobRuns).where(and(
      eq(schema.scheduledJobRuns.jobId, jobId),
      notInArray(schema.scheduledJobRuns.id, keep)
    ));
  }));
}

export async function runJob(
  userId: string,
  projectId: string,
  jobId: string,
  options: string | { confirmName?: string; via?: "api"; token?: string } = {}
): Promise<{ runId: string | null; alreadyRunning: boolean }> {
  const project = await getProjectForUser(userId, projectId);
  const current = await getJob(project.id, jobId);
  const confirmName = typeof options === "string" ? options : options.confirmName;
  const auditMeta = typeof options === "string" ? {} : options;
  if (confirmName !== undefined && confirmName !== current.name) {
    throw new HttpError(400, "Type the exact job name to confirm.", "confirmation_failed");
  }
  const started = await withMaintenanceLease(`scheduled-job-run:${current.id}`, () => withJobLock(current.id, async () => {
    const res = await onContainer(userId, project.id, async ({ project: p, session, scope }) =>
      session.script(
        runJobNow({ slug: p.slug, jobId: current.id, unitDir: unitDir(), scope }),
        { timeoutMs: 30_000, maxOutputBytes: 16 * 1024 }
      )
    );
    if (res.code === NOT_INSTALLED_EXIT) {
      throw new HttpError(409, "That job is not on your container any more. Save it again to put it back.", "not_installed");
    }
    if (res.code === JOB_RUN_CHANGED_EXIT || res.code === JOB_RUN_FINISHED_EXIT) {
      throw new HttpError(409, "The job changed state while it was being started. Refresh its run history and try again.", "conflict");
    }
    if (res.code !== 0) throw new HttpError(502, "Could not start the job.", "upstream");
    const line = res.stdout.split(/\r?\n/).find((candidate) => candidate.startsWith("RUN_STARTED|") || candidate.startsWith("RUN_ACTIVE|"));
    const match = line ? /^RUN_(STARTED|ACTIVE)\|([0-9a-f]{32})\|([^|]*)\|([^|]*)\|([^|]*)$/.exec(line.trim()) : null;
    const runId = match && JOB_RUN_ID.test(match[2]) ? match[2] : null;
    const alreadyRunning = line?.startsWith("RUN_ACTIVE|") ?? false;
    if (runId) {
      const active = match?.[3] === "active" || match?.[3] === "activating";
      const result = match?.[4] ?? "";
      const mainStatus = /^\d{1,3}$/.test(match?.[5] ?? "") ? Number(match![5]) : null;
      const state: JobRunState = active ? "running" : result === "success" ? "succeeded" : result ? "failed" : "unknown";
      const terminal = !active && Boolean(result);
      await storeStartedJobRun(current.id, runId, state, terminal ? mainStatus : null, terminal ? match?.[5] || null : null);
    }
    return { runId, alreadyRunning };
  }), 60_000);
  if (!started) throw new HttpError(409, "Another request is starting or cancelling this job. Refresh its run history and try again.", "conflict");
  await audit(userId, "job.run", project.id, { job: current.id, run: started.runId, alreadyRunning: started.alreadyRunning, ...auditMeta });
  return started;
}

/** Cancel this one stored invocation. The timer unit is never stopped or disabled. */
export async function cancelScheduledJobRun(
  userId: string,
  projectId: string,
  jobId: string,
  runId: string,
  auditMeta: { via?: "api"; token?: string } = {}
): Promise<JobRunView> {
  const recordId = storedRunId(jobId, runId);
  const project = await getProjectForUser(userId, projectId);
  const job = await getJob(project.id, jobId);
  const outcome = await withMaintenanceLease(`scheduled-job-run:${job.id}`, async () => {
  await syncJobRunHistory(userId, project.id, job.id);
  const run = await storedJobRun(job.id, runId);
  if (!run) {
    throw notFound("Job run not found");
  }
  if (["succeeded", "failed", "cancelled"].includes(run.state)) return jobRunView(run);

  // Claim the cancellation in SQLite before asking the remote manager to stop
  // the unit. This is intentionally per invocation and is safe across app workers.
  const db = await getDb();
  const requestedAt = run.cancelRequestedAt ?? new Date();
  if (!run.cancelRequestedAt) {
    const claimed = await withLockRetry(() => db.update(schema.scheduledJobRuns)
      .set({ state: "cancelling", cancelRequestedAt: requestedAt, updatedAt: requestedAt })
      .where(and(
        eq(schema.scheduledJobRuns.id, recordId),
        eq(schema.scheduledJobRuns.state, "running"),
        isNull(schema.scheduledJobRuns.cancelRequestedAt)
      ))
      .returning({ id: schema.scheduledJobRuns.id }));
    if (!claimed.length) {
      const refreshed = await storedJobRun(job.id, runId);
      if (refreshed && ["succeeded", "failed", "cancelled", "cancelling"].includes(refreshed.state)) return jobRunView(refreshed);
      throw new HttpError(409, "This invocation is no longer confirmed active. Refresh its run record before cancelling it.", "conflict");
    }
  }

  const remote = await onContainer(userId, project.id, async ({ project: p, session, scope }) =>
    session.script(
      cancelRemoteJobRun({ slug: p.slug, jobId: job.id, runId, scope }),
      { timeoutMs: 20_000, maxOutputBytes: 16 * 1024 }
    )
  );

  if (remote.code === JOB_RUN_CHANGED_EXIT || remote.code === JOB_RUN_FINISHED_EXIT) {
    // The invocation ended or changed between the database claim and systemd's
    // check. Clear only our claim, then refresh; never apply it to a newer run.
    await withLockRetry(() => db.update(schema.scheduledJobRuns)
      .set({ cancelRequestedAt: null, updatedAt: new Date() })
      .where(and(eq(schema.scheduledJobRuns.id, recordId), eq(schema.scheduledJobRuns.cancelRequestedAt, requestedAt))));
    await syncJobRunHistory(userId, project.id, job.id);
    const latest = await storedJobRun(job.id, runId);
    if (!latest) throw notFound("Job run not found");
    if (remote.code === JOB_RUN_CHANGED_EXIT) {
      throw new HttpError(409, "A different invocation replaced this run before it could be cancelled. No timer setting was changed.", "conflict");
    }
    return jobRunView(latest);
  }
  if (remote.code !== 0) {
    throw new HttpError(502, "Could not cancel this scheduled job invocation.", "upstream");
  }

  const remoteOutcome = remote.stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => line.startsWith("RUN_")) ?? "";
  if (remoteOutcome !== "RUN_CANCELLED" && !remoteOutcome.startsWith("RUN_STOP_PENDING")) {
    // Unknown remote output is not treated as proof that systemd stopped it.
    await withLockRetry(() => db.update(schema.scheduledJobRuns)
      .set({ cancelRequestedAt: null, updatedAt: new Date() })
      .where(and(eq(schema.scheduledJobRuns.id, recordId), eq(schema.scheduledJobRuns.cancelRequestedAt, requestedAt))));
    await syncJobRunHistory(userId, project.id, job.id);
    throw new HttpError(502, "systemd did not confirm the requested invocation's state.", "upstream");
  }

  // The end marker may arrive just after the stop request. A follow-up sync uses
  // its timestamp and service result to distinguish cancellation from normal exit.
  await syncJobRunHistory(userId, project.id, job.id);
  const updated = await storedJobRun(job.id, runId);
  if (!updated) throw notFound("Job run not found");
  await audit(userId, "job.run.cancel", project.id, { job: job.id, run: runId, outcome: remoteOutcome, ...auditMeta });
  return jobRunView(updated);
  }, 60_000);
  if (!outcome) throw new HttpError(409, "Another request is starting or cancelling this job. Refresh its run history and try again.", "conflict");
  return outcome;

}

export type JobState = "running" | "failed" | "ok" | "never" | "missing";

export type JobStatus = {
  id: string;
  state: JobState;
  /** The exit code of the last failed run. */
  exitCode: number | null;
  lastEndedAt: string | null;
  /** Whether the timer is armed on the container. */
  armed: boolean;
};

/** Read what systemd printed for each job (the J<n>_Key=value lines of jobStatus). */
export function parseJobStatuses(output: string, jobIds: string[]): JobStatus[] {
  const byJob: Record<string, string>[] = jobIds.map(() => ({}));
  for (const line of output.split(/\r?\n/)) {
    const m = /^J(\d+)_(\w+)=(.*)$/.exec(line.trim());
    if (!m) continue;
    const slot = byJob[Number(m[1])];
    if (slot) slot[m[2]] = m[3];
  }
  return jobIds.map((id, i) => {
    const v = byJob[i];
    const end = Number(v.LastEnd);
    const lastEndedAt = v.LastEnd && Number.isFinite(end) && end > 0 ? new Date(end * 1000).toISOString() : null;
    const exit = Number(v.ExecMainStatus);
    const failed = v.ActiveState === "failed" || (!!v.Result && v.Result !== "success");
    const state: JobState =
      v.LoadState !== "loaded"
        ? "missing"
        : v.ActiveState === "activating" || v.ActiveState === "active"
          ? "running"
          : failed
            ? "failed"
            : lastEndedAt
              ? "ok"
              : "never";
    return {
      id,
      state,
      exitCode: state === "failed" && Number.isFinite(exit) && exit > 0 ? exit : null,
      lastEndedAt,
      armed: v.TimerActiveState === "active",
    };
  });
}

/** How each of the project's jobs is doing right now, read from the container. */
export async function fetchJobStatuses(userId: string, projectId: string): Promise<JobStatus[]> {
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  const rows = await db
    .select({ id: schema.scheduledJobs.id })
    .from(schema.scheduledJobs)
    .where(eq(schema.scheduledJobs.projectId, project.id))
    .orderBy(asc(schema.scheduledJobs.createdAt));
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  return onContainer(userId, project.id, async ({ project: p, session, scope }) => {
    const res = await session.script(jobStatus({ slug: p.slug, jobIds: ids, scope }), { timeoutMs: 30_000 });
    if (res.code !== 0) throw new HttpError(502, "Could not read the jobs from your container.", "upstream");
    return parseJobStatuses(res.stdout, ids);
  });
}

/** Output for one exact systemd activation. */
export async function fetchJobRunLogs(userId: string, projectId: string, jobId: string, runId: string): Promise<string[]> {
  storedRunId(jobId, runId);
  const project = await getProjectForUser(userId, projectId);
  const current = await getJob(project.id, jobId);
  if (!(await storedJobRun(current.id, runId))) throw notFound("Job run not found");
  return onContainer(userId, project.id, async ({ project: p, session, scope }) => {
    const res = await session.script(
      jobRunLogs({ slug: p.slug, jobId: current.id, runId, lines: MAX_JOB_RUN_LOG_LINES, scope }),
      { timeoutMs: 30_000, maxOutputBytes: MAX_JOB_RUN_LOG_OUTPUT_BYTES }
    );
    if (res.code !== 0) throw new HttpError(502, "Could not read the job's output.", "upstream");
    if (res.stdout.trim() === "JOB_RUN_LOGS_UNAVAILABLE") {
      throw new HttpError(409, "This systemd journal cannot filter by invocation ID, so run-specific logs are unavailable.", "unsupported");
    }
    return res.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  });
}

/** Read the older aggregate journal view when this host cannot filter by invocation ID. */
async function fetchLegacyJobLogs(userId: string, projectId: string, jobId: string): Promise<string[]> {
  const project = await getProjectForUser(userId, projectId);
  const job = await getJob(project.id, jobId);
  return onContainer(userId, project.id, async ({ project: p, session, scope }) => {
    const { service } = jobUnits(p.slug, job.id, scope);
    const res = await session.script(journalTail(service, MAX_JOB_RUN_LOG_LINES), {
      timeoutMs: 30_000,
      maxOutputBytes: MAX_JOB_RUN_LOG_OUTPUT_BYTES,
    });
    if (res.code !== 0) throw new HttpError(502, "Could not read the job's output.", "upstream");
    return res.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  });
}

/** Read the latest run's output for the older job-level logs route, returning its exact ID too. */
export async function fetchLatestJobLogs(userId: string, projectId: string, jobId: string): Promise<{ runId: string | null; lines: string[] }> {
  const runs = await fetchJobRuns(userId, projectId, jobId, 1);
  const latest = runs[0];
  if (!latest) return { runId: null, lines: await fetchLegacyJobLogs(userId, projectId, jobId) };
  try {
    return { runId: latest.runId, lines: await fetchJobRunLogs(userId, projectId, jobId, latest.runId) };
  } catch (err) {
    // Older systemd journals cannot filter by invocation ID. Preserve the old
    // job-level log view without claiming aggregate lines belong to one run.
    if (!(err instanceof HttpError) || err.status !== 409) throw err;
    return { runId: null, lines: await fetchLegacyJobLogs(userId, projectId, jobId) };
  }
}

/** Compatibility helper for existing dashboard callers; it still reads one exact latest invocation. */
export async function fetchJobLogs(userId: string, projectId: string, jobId: string): Promise<string[]> {
  return (await fetchLatestJobLogs(userId, projectId, jobId)).lines;
}
