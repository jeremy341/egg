import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { open } from "@/server/crypto";
import { getDb, schema } from "@/server/db";
import { HttpError } from "@/server/http";
import { S3Error, readS3Config, uploadFile, type S3Config } from "../../scripts/s3-lib.mjs";

/**
 * Copies of an app's own Postgres database (its production DATABASE_URL or POSTGRES_URL) in the
 * S3-compatible storage Egg's own backups use (the BACKUP_S3_* settings). pg_dump runs where Egg
 * runs, and the upload is signed in-process, so no cloud CLI is needed. Scheduled copies run right
 * after Egg's own scheduled backup.
 */

export type BackupMetadata = {
  id: string;
  projectId: string;
  createdAt: string;
  status: "completed";
  objectKey: string;
  sizeBytes: number;
};

type Child = Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout" | "stderr" | "kill" | "once">;
export type BackupDependencies = {
  now: () => Date;
  spawn: (command: string, args: string[], options: { env: NodeJS.ProcessEnv; shell: false; stdio: ["pipe", "pipe", "pipe"] }) => Child;
  /** Upload one finished file under the storage's prefix. Returns the object's full key. */
  upload: (config: S3Config, name: string, file: string) => Promise<{ key: string }>;
  /** How long one pg_dump may run. */
  dumpTimeoutMs?: number;
};

/** A database that stops answering must not hold up every later scheduled backup. */
const DUMP_TIMEOUT_MS = 60 * 60_000;
const CONNECT_TIMEOUT_SECONDS = "30";

function connectionEnv(databaseUrl: string): NodeJS.ProcessEnv {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error("A valid PostgreSQL connection URL is required.");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") throw new Error("Only PostgreSQL databases can be backed up.");
  if (!url.hostname || !url.pathname.slice(1)) throw new Error("The PostgreSQL connection URL must include a host and database name.");
  return {
    NODE_ENV: process.env.NODE_ENV ?? "production",
    PATH: process.env.PATH,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
    ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
    PGHOST: url.hostname,
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    ...(url.searchParams.get("sslmode") ? { PGSSLMODE: url.searchParams.get("sslmode")! } : {}),
  };
}

/** No connection information is placed in argv, which is visible in process listings. */
export function buildPgDumpArgs(databaseUrl: string): string[] {
  // Validate the URL here so callers cannot bypass the supported protocol check.
  connectionEnv(databaseUrl);
  return ["--format=custom", "--no-owner", "--no-acl"];
}

/** The storage to copy to. Throws a message that names the setting at fault, never its value. */
export function backupStorage(env: NodeJS.ProcessEnv): S3Config {
  const settings = readS3Config(env);
  if (!settings) throw new HttpError(400, "Database copies go to the S3 storage Egg's own backups use. Ask whoever runs Egg to set the BACKUP_S3_* settings.", "storage_missing");
  if (!settings.ok) throw new HttpError(400, `The backup storage settings are incomplete: ${settings.problem}.`, "storage_missing");
  return settings.config;
}

function defaultSpawn(command: string, args: string[], options: { env: NodeJS.ProcessEnv; shell: false; stdio: ["pipe", "pipe", "pipe"] }): Child {
  return nodeSpawn(command, args, { ...options, windowsHide: true }) as Child;
}

const defaultDependencies: BackupDependencies = { now: () => new Date(), spawn: defaultSpawn, upload: uploadFile };

/** Run pg_dump into `file`. pg_dump writes the file itself, so nothing is held in memory. */
function dumpTo(file: string, databaseUrl: string, env: NodeJS.ProcessEnv, deps: BackupDependencies): Promise<void> {
  const pgEnv = connectionEnv(databaseUrl);
  const child = deps.spawn("pg_dump", [...buildPgDumpArgs(databaseUrl), `--file=${file}`], {
    env: { PGCONNECT_TIMEOUT: CONNECT_TIMEOUT_SECONDS, ...pgEnv, ...pickBackupPgVariables(env, pgEnv) }, shell: false, stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.end();
  child.stdout.resume();
  let errorText = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { errorText = (errorText + chunk).slice(-4000); });
  const timeoutMs = deps.dumpTimeoutMs ?? DUMP_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`pg_dump did not finish within ${Math.ceil(timeoutMs / 60_000)} minutes and was stopped.`));
      child.kill("SIGKILL");
    }, timeoutMs);
    child.once("error", (err: NodeJS.ErrnoException) => reject(err.code === "ENOENT"
      ? new Error("pg_dump is not installed where Egg runs, so the database could not be copied.")
      : err));
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`pg_dump failed${errorText ? `: ${errorText.trim()}` : "."}`)));
  }).finally(() => clearTimeout(timer));
}

export async function runDatabaseBackup(
  input: { projectId: string; databaseUrl: string; env?: NodeJS.ProcessEnv },
  deps: BackupDependencies = defaultDependencies
): Promise<BackupMetadata> {
  const env = input.env ?? process.env;
  buildPgDumpArgs(input.databaseUrl);
  const storage = backupStorage(env);
  const id = `${deps.now().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
  const name = `projects/${encodeURIComponent(input.projectId)}/${id}.dump`;
  const dir = await mkdtemp(path.join(tmpdir(), "egg-pgdump-"));
  try {
    const dump = path.join(dir, "database.dump");
    await dumpTo(dump, input.databaseUrl, env, deps);
    const { size } = await stat(dump);
    const { key } = await deps.upload(storage, name, dump);
    const metadata: BackupMetadata = { id, projectId: input.projectId, createdAt: deps.now().toISOString(), status: "completed", objectKey: key, sizeBytes: size };
    const meta = path.join(dir, "metadata.json");
    await writeFile(meta, JSON.stringify(metadata), { mode: 0o600 });
    await deps.upload(storage, `${name}.json`, meta);
    return metadata;
  } catch (error) {
    // A storage error is already free of keys; anything else is passed on as it is.
    if (error instanceof S3Error) throw new Error(`The copy could not be stored: ${error.message}`);
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Scheduled entry point: copies every production or all-environment DATABASE_URL or POSTGRES_URL. */
export async function runScheduledDatabaseBackups(env: NodeJS.ProcessEnv = process.env, deps: BackupDependencies = defaultDependencies) {
  const results: { projectId: string; status: "completed" | "skipped" | "failed"; error?: string }[] = [];
  // Without storage there is nowhere to copy to, and that is not a failure of each app.
  if (!readS3Config(env)) return results;
  const db = await getDb();
  const projects = await db.select({ id: schema.projects.id }).from(schema.projects);
  for (const project of projects) {
    const rows = await db.select().from(schema.envVars).where(eq(schema.envVars.projectId, project.id));
    const row = rows.find((candidate) => candidate.target === "production" && (candidate.key === "DATABASE_URL" || candidate.key === "POSTGRES_URL")) ??
      rows.find((candidate) => candidate.target === "all" && (candidate.key === "DATABASE_URL" || candidate.key === "POSTGRES_URL"));
    if (!row) { results.push({ projectId: project.id, status: "skipped" }); continue; }
    try {
      const databaseUrl = open(row.valueEnc, `env:${project.id}:${row.key}:${row.target}`);
      if (!/^postgres(?:ql)?:\/\//i.test(databaseUrl)) { results.push({ projectId: project.id, status: "skipped" }); continue; }
      await runDatabaseBackup({ projectId: project.id, databaseUrl, env }, deps);
      results.push({ projectId: project.id, status: "completed" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Backup failed.";
      console.warn(`Scheduled database copy for project ${project.id} failed: ${message}`);
      results.push({ projectId: project.id, status: "failed", error: message });
    }
  }
  return results;
}

function pickBackupPgVariables(env: NodeJS.ProcessEnv, parsed: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Keep storage credentials out of pg_dump's environment while allowing standard PG tuning settings.
  const result: NodeJS.ProcessEnv = { NODE_ENV: process.env.NODE_ENV ?? "production" };
  for (const [key, value] of Object.entries(env)) if (key.startsWith("PG") && value !== undefined && !(key in parsed)) result[key] = value;
  return result;
}
