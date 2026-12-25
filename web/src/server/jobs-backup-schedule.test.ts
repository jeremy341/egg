import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";

// Egg's own backup is due and runs; the apps' database copies must follow it.
vi.mock("@/server/backups", async (original) => ({
  ...(await original<typeof import("@/server/backups")>()),
  runScheduledBackupIfDue: vi.fn(async () => ({ id: "egg-backup" })),
}));
vi.mock("@/server/db-backup", async (original) => ({
  ...(await original<typeof import("@/server/db-backup")>()),
  runScheduledDatabaseBackups: vi.fn(async () => []),
}));

const { runScheduledBackupIfDue } = await import("@/server/backups");
const { runScheduledDatabaseBackups } = await import("@/server/db-backup");
const { startWorker } = await import("@/server/jobs");

let ctx: Awaited<ReturnType<typeof useFreshDb>>;

beforeAll(async () => {
  ctx = await useFreshDb();
});

afterAll(async () => {
  await ctx.cleanup();
});

it("copies the apps' Postgres databases on Egg's backup schedule, after Egg's own backup", async () => {
  const worker = startWorker({
    workerId: "backup-schedule-test",
    pollMs: 60_000,
    monitorMs: 0,
    statusMs: 0,
    backupMs: 60_000,
    workerOps: { claimNextJob: async () => null },
  });
  await vi.waitFor(() => expect(runScheduledDatabaseBackups).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  await worker.stop();
  expect(runScheduledBackupIfDue).toHaveBeenCalledTimes(1);
});

it("does not copy them when Egg's own backup was not due", async () => {
  vi.mocked(runScheduledBackupIfDue).mockClear().mockResolvedValue(null);
  vi.mocked(runScheduledDatabaseBackups).mockClear();
  // The first run left its lease cooling down for a whole period.
  await ctx.db.delete(schema.maintenanceLeases);
  const worker = startWorker({
    workerId: "backup-schedule-test-2",
    pollMs: 60_000,
    monitorMs: 0,
    statusMs: 0,
    backupMs: 60_000,
    workerOps: { claimNextJob: async () => null },
  });
  await vi.waitFor(() => expect(runScheduledBackupIfDue).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  await worker.stop();
  expect(runScheduledDatabaseBackups).not.toHaveBeenCalled();
});
