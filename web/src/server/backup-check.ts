import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, desc, eq, inArray } from "drizzle-orm";
import { audit } from "@/server/audit";
import { BACKUP_NAME, backupDirectory, lastBackups, type BackupRun } from "@/server/backups";
import { config } from "@/server/config";
import { getDb, schema } from "@/server/db";
import { HttpError, notFound } from "@/server/http";
import { withMaintenanceLease } from "@/server/maintenance-leases";

/**
 * Runs the same restore check as `pnpm verify-backup` (scripts/verify-backup.mjs) on a backup Egg wrote.
 * The script works on a temporary copy, so neither the backup nor the live database is changed.
 */

const CHECK_LOCK = "database-backup-check";
const CHECK_TIMEOUT_MS = 5 * 60_000;

export type BackupCheckLine = { status: "pass" | "fail" | "skip"; name: string; detail: string };
export type BackupCheckResult = { ok: boolean; checkedAt: string; lines: BackupCheckLine[] };

export type BackupListEntry = {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  ok: boolean;
  remoteOk: boolean;
  file: string | null;
  bytes: number;
  error: string | null;
  /** Whether the file is still in the backup folder. Older files are removed once BACKUP_KEEP is reached. */
  available: boolean;
  lastCheck: { ok: boolean; at: string } | null;
  /** When this backup was copied to S3 storage, or null when it was not. */
  uploadedAt: string | null;
};

/** Read the script's PASS, FAIL and SKIP lines. Folder names of this server are taken out of the details. */
export function parseCheckOutput(stdout: string, hide: string[] = []): BackupCheckLine[] {
  const lines: BackupCheckLine[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const match = /^(PASS|FAIL|SKIP) ([a-z_ ]+): (.*)$/.exec(raw);
    if (!match) continue;
    let detail = match[3];
    for (const folder of hide) if (folder) detail = detail.replaceAll(folder, "…").replaceAll(folder.replace(/\\/g, "/"), "…");
    lines.push({ status: match[1].toLowerCase() as BackupCheckLine["status"], name: match[2], detail });
  }
  return lines;
}

/** The backup file of a run, or null when it is gone. Only names Egg itself writes are ever opened. */
async function backupFile(run: Pick<BackupRun, "file" | "ok">): Promise<string | null> {
  if (!run.ok || !run.file || !BACKUP_NAME.test(run.file)) return null;
  try {
    const file = path.join(backupDirectory(), run.file);
    return (await stat(file)).isFile() ? file : null;
  } catch {
    return null;
  }
}

/** The newest backup attempts, whether each file is still there, and its last restore check. */
export async function listBackups(limit = 20): Promise<BackupListEntry[]> {
  const runs = await lastBackups(limit);
  const files = runs.flatMap((run) => (run.file ? [run.file] : []));
  const db = await getDb();
  const rows = files.length
    ? await db
        .select({ action: schema.auditLog.action, target: schema.auditLog.target, meta: schema.auditLog.meta, at: schema.auditLog.at })
        .from(schema.auditLog)
        .where(and(inArray(schema.auditLog.action, ["backup.check", "backup.upload"]), eq(schema.auditLog.level, "instance"), inArray(schema.auditLog.target, files)))
        .orderBy(desc(schema.auditLog.at), desc(schema.auditLog.id))
    : [];
  const checks = new Map<string, { ok: boolean; at: string }>();
  const uploads = new Map<string, string>();
  for (const row of rows) {
    if (!row.target) continue;
    if (row.action === "backup.upload") {
      if (!uploads.has(row.target)) uploads.set(row.target, row.at.toISOString());
    } else if (!checks.has(row.target)) {
      checks.set(row.target, { ok: checkPassed(row.meta), at: row.at.toISOString() });
    }
  }
  return Promise.all(
    runs.map(async (run) => ({
      id: run.id,
      startedAt: run.startedAt.toISOString(),
      finishedAt: run.finishedAt?.toISOString() ?? null,
      ok: run.ok,
      remoteOk: run.remoteOk,
      file: run.file,
      bytes: run.bytes,
      error: run.error,
      available: (await backupFile(run)) !== null,
      lastCheck: (run.file && checks.get(run.file)) || null,
      uploadedAt: (run.file && uploads.get(run.file)) || null,
    }))
  );
}

function checkPassed(meta: string | null): boolean {
  try {
    return (JSON.parse(meta ?? "{}") as { ok?: unknown }).ok === true;
  } catch {
    return false;
  }
}

/** The app and the worker start in web/; a start from the repository root is allowed too, like the backup hook. */
function scriptPath(): string {
  const root = path.basename(process.cwd()).toLowerCase() === "web" ? process.cwd() : path.join(process.cwd(), "web");
  return path.join(/* turbopackIgnore: true */ root, "scripts", "verify-backup.mjs");
}

function runScript(file: string, work: string): Promise<{ code: number | null; stdout: string }> {
  // The child gets only what it needs. APP_SECRET is passed so it can prove the backup's sealed values open.
  const env: Record<string, string> = { APP_SECRET: config().APP_SECRET, TMPDIR: work, TEMP: work, TMP: work };
  for (const name of ["PATH", "Path", "SystemRoot", "HOME", "NODE_ENV"]) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [scriptPath(), file, "--app-secret-env"],
      { env: env as NodeJS.ProcessEnv, timeout: CHECK_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 256 * 1024, windowsHide: true },
      (error, stdout) => {
        const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
        resolve({ code, stdout });
      }
    );
  });
}

/** Check one backup by the id of its run. Null means another check is already running. */
export async function checkBackup(actorId: string, runId: string): Promise<BackupCheckResult | null> {
  const db = await getDb();
  const run = await db.select().from(schema.backupRuns).where(eq(schema.backupRuns.id, runId)).get();
  if (!run) throw notFound("Backup not found");
  const file = await backupFile(run);
  if (!file) throw new HttpError(409, "This backup file is no longer in the backup folder, so it cannot be checked.", "backup_missing");

  return withMaintenanceLease(
    CHECK_LOCK,
    async () => {
      // The temporary copy goes in a folder of ours, so it is removed even when the check is stopped half way.
      const work = await mkdtemp(path.join(tmpdir(), "egg-backup-check-"));
      try {
        const { code, stdout } = await runScript(file, work);
        const lines = parseCheckOutput(stdout, [work, path.dirname(file)]);
        // Exit 0 and 1 are answers. Anything else, or no lines at all, means the check itself did not run.
        if ((code !== 0 && code !== 1) || lines.length === 0) {
          throw new HttpError(500, "The check could not run to the end, so nothing is known about this backup. Try again, or run pnpm verify-backup on the server.", "check_failed");
        }
        const ok = code === 0;
        const failed = lines.filter((line) => line.status === "fail").map((line) => line.name);
        await audit(actorId, "backup.check", run.file, { ok, ...(failed.length ? { failed: failed.join(", ") } : {}) }, { level: "instance" });
        return { ok, checkedAt: new Date().toISOString(), lines };
      } finally {
        // On Windows libSQL keeps the file locked for a few seconds after the child ends.
        await rm(work, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }).catch(() => {});
      }
    },
    60_000
  );
}
