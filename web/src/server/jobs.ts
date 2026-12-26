import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { config } from "@/server/config";
import { getDb, schema } from "@/server/db";
import { isUniqueViolation } from "@/server/db/errors";
import { backupScheduleIntervalMs, runScheduledBackupIfDue } from "@/server/backups";
import { runScheduledDatabaseBackups } from "@/server/db-backup";
import { runScheduledDatabaseOffsiteCopies } from "@/server/databases";
import { HEALTH_TICK_MS, runHealthPass, runMonitorPass } from "@/server/monitor";
import { runStatusProbes } from "@/server/nest-status";
import { withMaintenanceLease } from "@/server/maintenance-leases";
import {
  defaultDeps,
  runDeployJob,
  runRollbackJob,
  type PipelineDeps,
} from "@/server/deploy/pipeline";
import { reportCommitStatus } from "@/server/deploy/commit-status";
import { commentDeploymentOnPr } from "@/server/github/pulls";
import { notifyDeploymentFinished } from "@/server/notify";
import { dispatchDeploymentEvent } from "@/server/webhooks";

export type Job = typeof schema.jobs.$inferSelect;

/** How often workers renew their lease, and how long a missed lease is tolerated. */
const LEASE_RENEW_MS = 15_000;
const STALE_AFTER_MS = 60_000;

/** Atomically claim the oldest eligible job; the running-project index is a second guard against two
 * workers claiming different jobs for the same project. */
export async function claimNextJob(workerId: string): Promise<Job | null> {
  const db = await getDb();
  // Polled every second. An UPDATE takes SQLite's write lock even when it matches nothing, so look first.
  const queued = await db.select({ id: schema.jobs.id }).from(schema.jobs).where(eq(schema.jobs.state, "queued")).limit(1).get();
  if (!queued) return null;
  const now = new Date();
  const claimed = await db
    .update(schema.jobs)
    .set({
      state: "running",
      lockedBy: workerId,
      lockedAt: now,
      projectId: sql`(SELECT claimed_deployment.project_id FROM deployments AS claimed_deployment WHERE claimed_deployment.id = ${schema.jobs.deploymentId})`,
      attempts: sql`${schema.jobs.attempts} + 1`,
    })
    .where(
      and(
        eq(schema.jobs.state, "queued"),
        sql`${schema.jobs.id} = (
          SELECT candidate.id
          FROM jobs AS candidate
          JOIN deployments AS candidate_deployment
            ON candidate_deployment.id = candidate.deployment_id
          WHERE candidate.state = 'queued'
            AND NOT EXISTS (
              SELECT 1 FROM instance_settings AS maintenance
              JOIN projects AS maintenance_project ON maintenance_project.id = candidate_deployment.project_id
              WHERE maintenance.id = 'maintenance' AND maintenance.enabled = 1
                AND (maintenance.starts_at IS NULL OR maintenance.starts_at <= ${now.getTime()})
                AND (maintenance.ends_at IS NULL OR maintenance.ends_at > ${now.getTime()})
                AND maintenance_project.user_id <> ${process.env.SECURITY_REPORT_ADMIN_ID?.trim() || ""}
                AND NOT EXISTS (SELECT 1 FROM instance_admins AS granted WHERE granted.user_id = maintenance_project.user_id)
            )
            AND NOT EXISTS (
              SELECT 1 FROM cleanup_jobs AS cleanup
              JOIN projects AS cleanup_project ON cleanup_project.id = candidate_deployment.project_id
              WHERE cleanup.user_id = cleanup_project.user_id
                AND cleanup.state IN ('draining', 'running', 'failed')
                AND (cleanup.scope = 'account' OR cleanup.project_id = candidate_deployment.project_id)
            )
            AND NOT EXISTS (
              SELECT 1
              FROM jobs AS running_job
              JOIN deployments AS running_deployment
                ON running_deployment.id = running_job.deployment_id
              WHERE running_job.state = 'running'
                AND running_deployment.project_id = candidate_deployment.project_id
            )
          ORDER BY candidate.created_at, candidate.id
          LIMIT 1
        )`
      )
    )
    .returning()
    .catch((err: unknown) => {
      if (isUniqueViolation(err)) return [];
      throw err;
    });
  return claimed[0] ?? null;
}

/** Count expired leases. Do not free them: an SSH child may outlive its worker channel. */
export async function recoverStaleJobs(now = new Date()): Promise<number> {
  const db = await getDb();
  const cutoff = new Date(now.getTime() - STALE_AFTER_MS);
  const stale = await db
    .select()
    .from(schema.jobs)
    // A running row with no lock time (legacy pre-lease data) is stale too;
    // `NULL < cutoff` is never true, which used to hide it from this count while
    // its project stayed blocked forever by the running-job uniqueness index.
    .where(
      and(
        eq(schema.jobs.state, "running"),
        or(isNull(schema.jobs.lockedAt), lt(schema.jobs.lockedAt, cutoff))
      )
    );

  return stale.length;
}

/** Count jobs owned by a previously started instance without freeing their guard. */
export async function countOrphanedJobs(workerId: string): Promise<number> {
  const db = await getDb();
  const orphans = await db
    .select()
    .from(schema.jobs)
    .where(and(eq(schema.jobs.state, "running"), eq(schema.jobs.lockedBy, workerId)));
  return orphans.length;
}

/** Run a claimed job; shutdown aborts its pipeline and lease watcher so interrupted SSH work cannot retain a lease. */
/** Tell everyone who would have heard about any other failed deployment. Never throws. */
async function announceInternalFailure(deploymentId: string): Promise<void> {
  void dispatchDeploymentEvent(deploymentId, { state: "error" });
  void notifyDeploymentFinished(deploymentId);
  void commentDeploymentOnPr(deploymentId);
  try {
    const db = await getDb();
    const dep = await db.select().from(schema.deployments).where(eq(schema.deployments.id, deploymentId)).get();
    if (!dep?.commitSha) return;
    const project = await db.select().from(schema.projects).where(eq(schema.projects.id, dep.projectId)).get();
    if (!project || project.sourceProvider === "github" || project.sourceProvider === "generic") return;
    await reportCommitStatus(
      {
        sourceProvider: project.sourceProvider,
        providerConnectionId: project.providerConnectionId,
        userId: project.userId,
        repoFullName: project.repoFullName,
        repoUrl: project.repoUrl,
      },
      dep.commitSha,
      "failure",
      `${config().APP_URL}/projects/${project.slug}/deployments/${deploymentId}`
    );
  } catch (err) {
    console.warn(`Could not report the failure commit status for deployment ${deploymentId}:`, err instanceof Error ? err.message : err);
  }
}

export async function runClaimedJob(job: Job, deps: PipelineDeps = defaultDeps(), externalSignal?: AbortSignal) {
  const db = await getDb();
  const abort = new AbortController();
  const onExternalAbort = () => abort.abort();
  if (externalSignal) {
    if (externalSignal.aborted) abort.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const lockOwner = job.lockedBy;
  if (lockOwner === null) {
    externalSignal?.removeEventListener("abort", onExternalAbort);
    return;
  }

  // Keep cancellation responsive while renewing ownership less often. Stale
  // rows are intentionally left blocking until an operator confirms no remote
  // command can still mutate the project.
  let checking = false;
  let renewedAt = Date.now();
  const watcher = setInterval(async () => {
    // Once shutdown aborts a job, stop renewing its lease immediately even if
    // the remote call ignores the abort signal and is still hanging.
    if (abort.signal.aborted) {
      clearInterval(watcher);
      return;
    }
    if (checking) return;
    checking = true;
    try {
      const owned = await db
        .select({ id: schema.jobs.id })
        .from(schema.jobs)
        .where(and(eq(schema.jobs.id, job.id), eq(schema.jobs.state, "running"), eq(schema.jobs.lockedBy, lockOwner)))
        .get();
      if (!owned) {
        abort.abort();
        return;
      }
      if (Date.now() - renewedAt >= LEASE_RENEW_MS) {
        const renewed = await db
          .update(schema.jobs)
          .set({ lockedAt: new Date() })
          .where(and(eq(schema.jobs.id, job.id), eq(schema.jobs.state, "running"), eq(schema.jobs.lockedBy, lockOwner)))
          .returning({ id: schema.jobs.id });
        if (renewed.length === 0) {
          abort.abort();
          return;
        }
        renewedAt = Date.now();
      }
      const d = await db
        .select({ state: schema.deployments.state })
        .from(schema.deployments)
        .where(eq(schema.deployments.id, job.deploymentId))
        .get();
      if (d?.state === "canceled") abort.abort();
    } catch {
      /* the next tick retries */
    } finally {
      checking = false;
    }
  }, 2000);

  try {
    if (job.type === "rollback") await runRollbackJob(job.deploymentId, deps, abort.signal);
    else await runDeployJob(job.deploymentId, deps, abort.signal);
    await db.update(schema.jobs).set({ state: "done" }).where(and(eq(schema.jobs.id, job.id), eq(schema.jobs.state, "running"), eq(schema.jobs.lockedBy, lockOwner)));
  } catch (err) {
    try {
      const failed = await db
        .update(schema.jobs)
        .set({ state: "failed", error: String((err as Error)?.message ?? err).slice(0, 500) })
        .where(and(eq(schema.jobs.id, job.id), eq(schema.jobs.state, "running"), eq(schema.jobs.lockedBy, lockOwner)))
        .returning({ id: schema.jobs.id });
      // The pipeline records its own failures. One that escapes it would otherwise leave the
      // deployment unfinished for ever, with monitoring and deploy hooks waiting on it.
      if (failed.length > 0) {
        const ended = await db
          .update(schema.deployments)
          .set({ state: "error", error: "Egg hit an internal error while running this deployment. Deploy again.", finishedAt: new Date() })
          .where(and(eq(schema.deployments.id, job.deploymentId), inArray(schema.deployments.state, ["queued", "building", "deploying"])))
          .returning({ id: schema.deployments.id });
        if (ended.length > 0) void announceInternalFailure(job.deploymentId);
      }
    } catch (dbErr) {
      // The failure could not be recorded. Rethrow so the worker logs it and
      // the stale-lease flow takes over, instead of losing the job silently.
      throw new Error(
        `Could not record the failure of job ${job.id}: ${String((dbErr as Error)?.message ?? dbErr)} (job failed with: ${String((err as Error)?.message ?? err)})`
      );
    }
  } finally {
    clearInterval(watcher);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

export type WorkerHandle = {
  stop: () => Promise<void>;
  workerId: string;
  /** Ids of jobs that are claimed and still being processed. */
  unfinishedJobIds: () => string[];
  /** Abort every in-flight job so their pipelines and lease watchers stop. */
  abort: () => void;
};

/** How long to wait for in-flight jobs before aborting them, and then for the aborted jobs to clean up. */
const DEFAULT_SHUTDOWN_GRACE_MS = 30_000;
/** With the grace period, this has to fit inside `stop_grace_period` of the worker in compose.yaml. */
const SHUTDOWN_CLEANUP_MS = 30_000;

function within(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  return Promise.race([work.then(() => true), deadline]).finally(() => clearTimeout(timer));
}

/**
 * Stop taking jobs and let the running ones finish. Past the deadline they are aborted, and then waited for
 * again: an aborted deployment still has to stop its remote build and record that it failed.
 */
export async function drainWorker(
  worker: Pick<WorkerHandle, "stop" | "abort" | "unfinishedJobIds">,
  options: { graceMs?: number; cleanupMs?: number } = {}
): Promise<void> {
  const raw = process.env.WORKER_SHUTDOWN_GRACE_MS?.trim();
  const configured = raw ? Number(raw) : NaN;
  const graceMs = options.graceMs ?? (Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_SHUTDOWN_GRACE_MS);
  if (await within(worker.stop(), graceMs)) return;
  const ids = worker.unfinishedJobIds();
  console.error(`Shutdown deadline (${graceMs}ms) reached with ${ids.length} unfinished job(s)${ids.length ? `: ${ids.join(", ")}` : ""}. Aborting them.`);
  worker.abort();
  if (!(await within(worker.stop(), options.cleanupMs ?? SHUTDOWN_CLEANUP_MS))) {
    console.error("Some jobs did not stop in time. They stay guarded until an operator recovers them.");
  }
}

type SignalSource = Pick<NodeJS.Process, "listeners" | "removeAllListeners" | "on" | "exit">;

/**
 * Drain the worker embedded in the web app before the process goes. Whatever already listened for the signal
 * (Next.js exits from its own handler) runs only once the jobs are done. A second signal does not wait.
 */
export function stopWorkerOnSignals(worker: Parameters<typeof drainWorker>[0], proc: SignalSource = process): void {
  let draining = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const others = proc.listeners(signal) as Array<(signal: NodeJS.Signals) => void>;
    proc.removeAllListeners(signal);
    proc.on(signal, () => {
      if (draining) proc.exit(1);
      draining = true;
      void drainWorker(worker).finally(() => {
        if (others.length === 0) proc.exit(0);
        for (const listener of others) listener(signal);
      });
    });
  }
}

/** Interval env vars: an empty or non-numeric value would otherwise silently disable the interval. */
function envIntervalMs(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Poll for jobs until stopped. Used by `pnpm worker` and the embedded worker. */
export function startWorker(options: {
  concurrency?: number;
  pollMs?: number;
  /** How often to check uptime and sample usage. 0 turns the monitor off. */
  monitorMs?: number;
  /** How often to check that Nest and Egg answer, for the public Nest status page. 0 turns it off. */
  statusMs?: number;
  /** Override the configured database backup interval in tests. 0 turns scheduled backups off. */
  backupMs?: number;
  /** How often database dumps not yet in S3 are copied. 0 turns it off. Defaults to hourly. */
  offsiteMs?: number;
  deps?: PipelineDeps;
  workerId?: string;
  onError?: (err: unknown) => void;
  /** Injectable worker operations for deterministic lifecycle tests. */
  workerOps?: {
    claimNextJob?: typeof claimNextJob;
    runClaimedJob?: typeof runClaimedJob;
  };
} = {}): WorkerHandle {
  const workerId = options.workerId ?? `worker-${randomUUID().slice(0, 8)}`;
  const concurrency = options.concurrency ?? 2;
  const pollMs = options.pollMs ?? 1000;
  let running = 0;
  let stopped = false;
  const inFlight = new Set<Promise<void>>();
  const inFlightIds = new Set<string>();
  const shutdownAbort = new AbortController();
  let activeTick: Promise<void> | null = null;
  let staleReported = false;

  const reportStale = async () => {
    const staleCount = await recoverStaleJobs();
    if (staleCount > 0 && !staleReported) {
      staleReported = true;
      console.warn(
        `${staleCount} deployment job lease(s) expired. They remain blocked until an operator confirms that remote work stopped; see docs/selfhost/README.md, "Recovering a stale deployment".`
      );
    } else if (staleCount === 0) {
      staleReported = false;
    }
  };

  const tick = () => {
    if (stopped || activeTick) return activeTick ?? Promise.resolve();
    const runTick = async () => {
      try {
        while (running < concurrency && !stopped) {
          const job = await (options.workerOps?.claimNextJob ?? claimNextJob)(workerId);
          if (!job) break;
          // A claim made before stop owns a running queue row, so start and track it
          // even if stop was requested while the database claim was in progress.
          running++;
          inFlightIds.add(job.id);
          const p = (options.workerOps?.runClaimedJob ?? runClaimedJob)(job, options.deps, shutdownAbort.signal)
            .catch((err: unknown) => {
              // runClaimedJob should not reject, but if it does (for example a failed status write
              // before its own catch), it must not become an unhandled rejection that crashes the web process.
              if (options.onError) {
                try {
                  options.onError(err);
                } catch {
                  console.error(`Job ${job.id} failed and the error reporter also failed.`, err);
                }
              } else {
                console.error(`Job ${job.id} failed outside its normal error path.`, err);
              }
            })
            .finally(() => {
              running--;
              inFlight.delete(p);
              inFlightIds.delete(job.id);
            });
          inFlight.add(p);
        }
      } catch (err) {
        options.onError?.(err);
      }
    };
    activeTick = runTick().finally(() => {
      activeTick = null;
    });
    return activeTick;
  };

  void (async () => {
    try {
      await countOrphanedJobs(workerId);
      await reportStale();
    } catch (err) {
      options.onError?.(err);
    }
  })();

  const interval = setInterval(() => void tick(), pollMs);
  void tick();
  const staleTimer = setInterval(() => void reportStale().catch(options.onError), 5 * 60_000);

  const monitorMs = options.monitorMs ?? envIntervalMs(process.env.MONITOR_INTERVAL_MS, 5 * 60_000);
  let monitoring = false;
  const monitorTimer =
    monitorMs > 0
      ? setInterval(() => {
          if (monitoring || stopped) return;
          monitoring = true;
          void withMaintenanceLease("monitor-schedule", () => runMonitorPass(options.onError), 60_000, monitorMs)
            .catch(options.onError)
            .finally(() => {
              monitoring = false;
            });
        }, monitorMs)
      : null;

  // Projects with their own check interval. Off together with the monitor.
  let checkingHealth = false;
  const healthTimer =
    monitorMs > 0
      ? setInterval(() => {
          if (checkingHealth || stopped) return;
          checkingHealth = true;
          void runHealthPass(options.onError)
            .catch(options.onError)
            .finally(() => {
              checkingHealth = false;
            });
        }, HEALTH_TICK_MS)
      : null;

  const statusMs = options.statusMs ?? envIntervalMs(process.env.STATUS_PROBE_INTERVAL_MS, 60_000);
  let probing = false;
  const statusTimer =
    statusMs > 0
      ? setInterval(() => {
          if (probing || stopped) return;
          probing = true;
          void withMaintenanceLease("status-probe-schedule", () => runStatusProbes(), 60_000, statusMs)
            .catch(options.onError)
            .finally(() => {
              probing = false;
            });
        }, statusMs)
      : null;

  const backupMs = options.backupMs ?? backupScheduleIntervalMs();
  let backingUp = false;
  let activeBackup: Promise<void> | null = null;
  const scheduleBackup = () => {
    if (backingUp || stopped) return;
    backingUp = true;
    activeBackup = withMaintenanceLease("backup-schedule", async () => {
      const run = await runScheduledBackupIfDue();
      // Apps' own Postgres databases are copied on the same schedule, to the same storage.
      if (run) await runScheduledDatabaseBackups();
    }, 60_000, backupMs)
      .then(() => {})
      .catch((err) => {
        if (options.onError) {
          try {
            options.onError(err);
          } catch {
            console.error("Scheduled backup failed and the error reporter also failed.", err);
          }
        } else {
          console.error("Scheduled backup could not acquire its maintenance lease.", err);
        }
      })
      .finally(() => {
        backingUp = false;
        activeBackup = null;
      });
  };
  const backupTimer = backupMs > 0 ? setInterval(scheduleBackup, backupMs) : null;
  if (backupMs > 0) scheduleBackup();

  // Each one-click database runs its own dump timer on its server, so Egg cannot know when a dump
  // lands. Checking hourly copies each new dump to S3 soon after it is made, and retries failures.
  const offsiteMs = options.offsiteMs ?? envIntervalMs(process.env.DATABASE_OFFSITE_INTERVAL_MS, 60 * 60_000);
  let copyingOffsite = false;
  let activeOffsite: Promise<void> | null = null;
  const scheduleOffsite = () => {
    if (copyingOffsite || stopped) return;
    copyingOffsite = true;
    activeOffsite = withMaintenanceLease("database-offsite-copies", () => runScheduledDatabaseOffsiteCopies(), 60_000, offsiteMs)
      .then(() => {})
      .catch((err) => {
        if (options.onError) options.onError(err);
        else console.error("Off-server database copies could not run.", err);
      })
      .finally(() => {
        copyingOffsite = false;
        activeOffsite = null;
      });
  };
  const offsiteTimer = offsiteMs > 0 ? setInterval(scheduleOffsite, offsiteMs) : null;

  return {
    workerId,
    unfinishedJobIds: () => [...inFlightIds],
    abort: () => shutdownAbort.abort(),
    stop: async () => {
      stopped = true;
      clearInterval(interval);
      clearInterval(staleTimer);
      if (monitorTimer) clearInterval(monitorTimer);
      if (healthTimer) clearInterval(healthTimer);
      if (statusTimer) clearInterval(statusTimer);
      if (backupTimer) clearInterval(backupTimer);
      if (offsiteTimer) clearInterval(offsiteTimer);
      await activeTick;
      if (activeBackup) await activeBackup;
      if (activeOffsite) await activeOffsite;
      await Promise.allSettled([...inFlight]);
    },
  };
}
