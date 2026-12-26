/** Starts app maintenance and, when enabled, the deployment worker. */
/** An empty or non-numeric WORKER_CONCURRENCY would otherwise be 0 or NaN and silently disable the worker. */
function workerConcurrency(): number {
  const raw = process.env.WORKER_CONCURRENCY;
  if (raw === undefined || raw.trim() === "") return 2;
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed >= 1) return parsed;
  console.warn("invalid WORKER_CONCURRENCY, using 2:", raw);
  return 2;
}

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const startupState = globalThis as typeof globalThis & {
    __eggClaimAnnounced?: boolean;
    __eggCleanupWorker?: unknown;
    __eggAnalyticsPruner?: ReturnType<typeof setInterval>;
    __eggWorker?: unknown;
  };

  if (!startupState.__eggClaimAnnounced) {
    startupState.__eggClaimAnnounced = true;
    void import("@/server/setup-claim").then((m) => m.announceSetupToken());
  }

  if (!startupState.__eggCleanupWorker) {
    const { startCleanupWorker } = await import("@/server/cleanup");
    startupState.__eggCleanupWorker = startCleanupWorker({ onError: (err) => console.error("cleanup worker failed", err) });
  }

  if (!startupState.__eggAnalyticsPruner) {
    const prune = async () => {
      const { withMaintenanceLease } = await import("@/server/maintenance-leases");
      await withMaintenanceLease("analytics-and-source-retention", async () => {
        try {
          const { prunePageviews } = await import("@/server/analytics");
          await prunePageviews();
        } catch (err) {
          console.error("analytics retention cleanup failed", err);
        }
        try {
          const { pruneReportSources } = await import("@/server/security-reports");
          await pruneReportSources();
        } catch (err) {
          console.error("report source cleanup failed", err);
        }
      }, 60_000, 15 * 60_000);
      try {
        const { pruneAuditLog } = await import("@/server/audit-retention");
        await pruneAuditLog();
      } catch (err) {
        console.error("audit log cleanup failed", err);
      }
      const { pruneDeploymentLogs } = await import("@/server/retention");
      await pruneDeploymentLogs();
    };
    void prune().catch((err) => console.error("retention maintenance failed", err));
    startupState.__eggAnalyticsPruner = setInterval(
      () => void prune().catch((err) => console.error("retention maintenance failed", err)),
      15 * 60_000,
    );
    startupState.__eggAnalyticsPruner.unref?.();
  }
  if (process.env.RUN_WORKER !== "1") return;

  if (startupState.__eggWorker) return;

  const { startWorker, stopWorkerOnSignals } = await import("@/server/jobs");
  const worker = startWorker({
    concurrency: workerConcurrency(),
    onError: (err) => console.error("worker error", err),
  });
  startupState.__eggWorker = worker;
  stopWorkerOnSignals(worker);
}
