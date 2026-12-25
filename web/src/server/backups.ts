import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, chmod, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { createGzip } from "node:zlib";
import { audit } from "@/server/audit";
import { config } from "@/server/config";
import { getDb, schema, withLockRetry, type Db } from "@/server/db";
import { withMaintenanceLease } from "@/server/maintenance-leases";
import { S3Error, describeTarget, readS3Config, uploadFile, type S3Config } from "../../scripts/s3-lib.mjs";

const HOUR_MS = 60 * 60 * 1000;
const RUN_LOCK = "database-backup-run";
const HISTORY_LIMIT = 100;
/** The only file names Egg writes and prunes; anything else in the folder is not ours. */
export const BACKUP_NAME = /^egg-\d{8}-\d{6}\.db\.gz$/;
const QUOTATION_MARKS = /[\p{Quotation_Mark}`]/u;
const UNSUPPORTED_CHMOD_CODES = new Set(["ENOSYS", "ENOTSUP", "EOPNOTSUPP"]);

export type BackupRun = typeof schema.backupRuns.$inferSelect;

export type BackupStatus = {
  enabled: boolean;
  intervalHours: number | null;
  lastOkAt: Date | null;
  lastFailureAt: Date | null;
  ageHours: number | null;
  overdue: boolean;
  /** The newest finished backup was saved here but did not get off this server. */
  remoteFailed: boolean;
};

/** Where copies in S3-compatible storage stand. Holds no keys. */
export type OffsiteStatus = {
  /** BACKUP_S3_* settings are present, whether or not they are complete. */
  configured: boolean;
  /** What is wrong with the settings, naming the settings only. */
  problem: string | null;
  /** Host, bucket and folder. */
  target: string | null;
  lastUploadAt: Date | null;
  lastUploadFile: string | null;
};

export function offsiteSettings() {
  return readS3Config(process.env);
}

export async function offsiteStatus(): Promise<OffsiteStatus> {
  const settings = offsiteSettings();
  const db = await getDb();
  const last = await db
    .select({ at: schema.auditLog.at, file: schema.auditLog.target })
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.action, "backup.upload"), eq(schema.auditLog.level, "instance")))
    .orderBy(desc(schema.auditLog.at), desc(schema.auditLog.id))
    .limit(1)
    .get();
  return {
    configured: settings !== null,
    problem: settings && !settings.ok ? settings.problem : null,
    target: settings?.ok ? describeTarget(settings.config) : null,
    lastUploadAt: last?.at ?? null,
    lastUploadFile: last?.file ?? null,
  };
}

/** Copy one finished backup to S3. Null on success, otherwise a reason that is safe to store and show. */
async function copyToS3(target: S3Config, name: string, filePath: string): Promise<string | null> {
  try {
    await uploadFile(target, name, filePath);
    return null;
  } catch (error) {
    return error instanceof S3Error ? error.message : "The backup file could not be sent";
  }
}

export function backupScheduleIntervalMs(): number {
  const hours = config().BACKUP_SCHEDULE_HOURS;
  return hours === undefined ? 0 : hours * HOUR_MS;
}

/** Return the newest backup attempts, including one that is still running. */
export async function lastBackups(n = 20): Promise<BackupRun[]> {
  const limit = Number.isFinite(n) ? Math.max(0, Math.min(HISTORY_LIMIT, Math.trunc(n))) : 20;
  const db = await getDb();
  return db.select().from(schema.backupRuns).orderBy(desc(schema.backupRuns.startedAt)).limit(limit);
}

/** Compare the latest successful local copy with the configured interval. */
export async function backupStatus(now = new Date()): Promise<BackupStatus> {
  const hours = config().BACKUP_SCHEDULE_HOURS ?? null;
  const db = await getDb();
  const completed = await db
    .select({ finishedAt: schema.backupRuns.finishedAt, ok: schema.backupRuns.ok, remoteOk: schema.backupRuns.remoteOk, error: schema.backupRuns.error })
    .from(schema.backupRuns)
    .where(isNotNull(schema.backupRuns.finishedAt))
    .orderBy(desc(schema.backupRuns.finishedAt))
    .limit(HISTORY_LIMIT);
  const lastOkAt = completed.find((run) => run.ok)?.finishedAt ?? null;
  const failed = completed.find((run) => !run.ok || !run.remoteOk || run.error !== null);
  const lastFailureAt = failed?.finishedAt ?? null;
  const ageHours = lastOkAt ? Math.max(0, (now.getTime() - lastOkAt.getTime()) / HOUR_MS) : null;
  const enabled = hours !== null;
  const overdue = enabled && (lastOkAt === null || now.getTime() - lastOkAt.getTime() > hours * HOUR_MS);
  const remoteFailed = completed.find((run) => run.ok)?.remoteOk === false;
  return { enabled, intervalHours: hours, lastOkAt, lastFailureAt, ageHours, overdue, remoteFailed };
}

/** Run a manual backup. A null result means another process already holds the run lease. */
export async function runBackupNow(actorId: string | null = null): Promise<BackupRun | null> {
  try {
    return await withMaintenanceLease(RUN_LOCK, () => performBackup(actorId), 5 * 60_000);
  } catch {
    // A worker must stay up when storage or the database refuses a backup.
    return failedResult(randomUUID(), new Date(), "Backup could not be started");
  }
}

/**
 * Measured from when the last good run started: the timer ticks one interval after that, while the run
 * finished later, so measuring from its end would skip every other tick. The margin covers timer drift.
 */
async function scheduledBackupDue(now = new Date()): Promise<boolean> {
  const interval = backupScheduleIntervalMs();
  const db = await getDb();
  const last = await db
    .select({ startedAt: schema.backupRuns.startedAt })
    .from(schema.backupRuns)
    .where(and(eq(schema.backupRuns.ok, true), isNotNull(schema.backupRuns.finishedAt)))
    .orderBy(desc(schema.backupRuns.startedAt))
    .limit(1)
    .get();
  return !last || now.getTime() - last.startedAt.getTime() >= interval - Math.min(60_000, interval / 10);
}

/** Called under the worker's periodic maintenance lease. */
export async function runScheduledBackupIfDue(): Promise<BackupRun | null> {
  try {
    if (!config().BACKUP_SCHEDULE_HOURS) return null;
    return await withMaintenanceLease(
      RUN_LOCK,
      async () => {
        if (!(await scheduledBackupDue())) return null;
        return performBackup(null);
      },
      5 * 60_000,
    );
  } catch {
    // Scheduled failures are represented in backup_runs whenever the database is writable.
    return null;
  }
}

async function performBackup(actorId: string | null): Promise<BackupRun> {
  const id = randomUUID();
  const startedAt = new Date();
  let db: Db;
  try {
    db = await getDb();
  } catch {
    return failedResult(id, startedAt, "Backup database unavailable");
  }

  let file: string | null = timestampName(startedAt).replace(/\.db$/, ".db.gz");
  let bytes = 0;
  let ok = false;
  let remoteOk = true;
  let uploaded = false;
  let error: string | null = null;
  let rawPath: string | null = null;
  let gzipTempPath: string | null = null;
  let backupPath: string | null = null;

  await withLockRetry(() =>
    db.insert(schema.backupRuns).values({
      id,
      startedAt,
      finishedAt: null,
      ok: false,
      remoteOk: true,
      file: null,
      bytes: 0,
      error: null,
    }),
  );

  try {
    const settings = config();
    const backupDir = backupDirectory();
    assertSqlitePath(backupDir);
    await withLockRetry(() => db.update(schema.backupRuns).set({ file }).where(eq(schema.backupRuns.id, id)));
    await mkdir(backupDir, { recursive: true, mode: 0o700 });
    await chmodIfSupported(backupDir, 0o700);

    const rawName = await nextBackupName(backupDir, startedAt);
    file = rawName.replace(/\.db$/, ".db.gz");
    rawPath = path.join(backupDir, rawName);
    backupPath = path.join(backupDir, file);
    gzipTempPath = path.join(backupDir, `.${file}.${id}.partial`);
    await withLockRetry(() => db.update(schema.backupRuns).set({ file }).where(eq(schema.backupRuns.id, id)));

    // Drizzle's run uses the same pooled libSQL client as the rest of the app.
    await db.run(sql.raw(`VACUUM INTO '${assertSqlitePath(rawPath)}'`));
    await chmodIfSupported(rawPath, 0o600);
    await pipeline(
      createReadStream(rawPath),
      createGzip(),
      createWriteStream(gzipTempPath, { flags: "wx", mode: 0o600 }),
    );
    bytes = (await stat(gzipTempPath)).size;
    await rename(gzipTempPath, backupPath);
    gzipTempPath = null;
    await chmodIfSupported(backupPath, 0o600);
    ok = true;

    const offServer: string[] = [];
    if (settings.BACKUP_REMOTE_HOOK) {
      try {
        await runRemoteHook(settings.BACKUP_REMOTE_HOOK, backupPath);
      } catch {
        offServer.push("Remote backup hook failed");
      }
    }
    // The hook and S3 are independent: one failing does not stop the other.
    const s3 = offsiteSettings();
    if (s3) {
      const failure = s3.ok ? await copyToS3(s3.config, file, backupPath) : s3.problem;
      if (failure === null) uploaded = true;
      else {
        offServer.push(`S3 upload failed: ${failure}`);
        console.warn("Database backup S3 upload failed:", failure);
      }
    }
    if (offServer.length > 0) {
      remoteOk = false;
      error = offServer.join("; ");
    }

    try {
      await pruneOldBackups(backupDir, settings.BACKUP_KEEP);
    } catch {
      error ??= "Backup retention cleanup failed";
    }
  } catch {
    error = "Local backup failed";
  } finally {
    for (const temporary of [rawPath, gzipTempPath]) {
      if (temporary) await rm(temporary, { force: true, maxRetries: 100, retryDelay: 100 }).catch(() => {});
    }
  }

  const finishedAt = new Date();
  const updates = { finishedAt, ok, remoteOk, file, bytes, error };
  await withLockRetry(() => db.update(schema.backupRuns).set(updates).where(eq(schema.backupRuns.id, id)));
  await pruneRunHistory(db);

  if (ok) {
    await audit(actorId, "backup.run", file, { bytes, remoteOk }, { level: "instance" });
  }
  if (uploaded) {
    await audit(actorId, "backup.upload", file, { bytes }, { level: "instance" });
  }
  if (!ok || !remoteOk || error === "Backup retention cleanup failed") {
    await audit(actorId, "backup.failed", file, { localOk: ok, remoteOk, error }, { level: "instance" });
  }

  return { id, startedAt, ...updates };
}

function failedResult(id: string, startedAt: Date, message: string): BackupRun {
  return { id, startedAt, finishedAt: new Date(), ok: false, remoteOk: false, file: null, bytes: 0, error: message };
}

/** Where backups are written: BACKUP_DIR, or a `backups` folder beside a local SQLite database. */
export function backupDirectory(): string {
  const settings = config();
  const databasePath = localDatabasePath(settings.DATABASE_URL);
  return path.resolve(settings.BACKUP_DIR ?? path.join(path.dirname(databasePath), "backups"));
}

function localDatabasePath(url: string): string {
  if (!url.startsWith("file:") || url.startsWith("file::memory:")) {
    throw new Error("Backups require a local file database");
  }
  const file = url.slice("file:".length).split("?")[0];
  if (!file) throw new Error("Backups require a local file database");
  return path.resolve(file);
}

function assertSqlitePath(file: string): string {
  if (QUOTATION_MARKS.test(file)) throw new Error("Backup paths cannot contain quote characters");
  return file.replace(/\\/g, "/");
}

async function chmodIfSupported(file: string, mode: number): Promise<void> {
  try {
    await chmod(file, mode);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === "win32" || (code && UNSUPPORTED_CHMOD_CODES.has(code))) return;
    throw error;
  }
}

function timestampName(date: Date): string {
  const part = (value: number) => String(value).padStart(2, "0");
  return `egg-${date.getUTCFullYear()}${part(date.getUTCMonth() + 1)}${part(date.getUTCDate())}-${part(date.getUTCHours())}${part(date.getUTCMinutes())}${part(date.getUTCSeconds())}.db`;
}

async function nextBackupName(directory: string, now: Date): Promise<string> {
  let stamp = now.getTime();
  for (let attempt = 0; attempt < 120; attempt++, stamp += 1000) {
    const name = timestampName(new Date(stamp));
    try {
      await access(path.join(directory, name));
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    try {
      await access(path.join(directory, `${name}.gz`));
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return name;
  }
  throw new Error("No unused backup name is available");
}

async function pruneOldBackups(directory: string, keep: number): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isFile() && BACKUP_NAME.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const name of names.slice(keep)) {
    await rm(path.join(directory, name), { force: true, maxRetries: 100, retryDelay: 100 });
  }
}

async function pruneRunHistory(db: Db): Promise<void> {
  const overflow = await db
    .select({ id: schema.backupRuns.id })
    .from(schema.backupRuns)
    .orderBy(desc(schema.backupRuns.startedAt))
    .limit(HISTORY_LIMIT)
    .offset(HISTORY_LIMIT);
  if (overflow.length > 0) {
    await withLockRetry(() => db.delete(schema.backupRuns).where(inArray(schema.backupRuns.id, overflow.map((run) => run.id))));
  }
}

function runRemoteHook(hook: string, filePath: string): Promise<void> {
  const executable = path.isAbsolute(hook)
    ? hook
    : path.resolve(path.basename(process.cwd()).toLowerCase() === "web" ? ".." : ".", hook);
  return new Promise((resolve, reject) => {
    execFile(executable, [filePath], { timeout: 5 * 60_000, windowsHide: true }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}
