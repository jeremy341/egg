import { randomBytes } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { assertAccountCanWrite } from "@/server/account-standing";
import { audit } from "@/server/audit";
import { probeTargetCapabilities } from "@/server/capabilities";
import { config } from "@/server/config";
import { newId, open, seal } from "@/server/crypto";
import { getDb, schema, withLockRetry, type Db } from "@/server/db";
import { isUniqueViolation } from "@/server/db/errors";
import { DATABASE_ENGINES, type DatabaseEngine, type DatabaseRow } from "@/server/db/schema";
import {
  BACKUP_FILE,
  BUSY_EXIT,
  DATABASE_NAME,
  DATABASE_VERSIONS,
  ENGINE_PORT,
  NOT_RUNNING_EXIT,
  VOLUME_EXISTS_EXIT,
  connectionUrl,
  databaseBackupsScript,
  databaseDir,
  databaseImage,
  databaseNetwork,
  databaseRemoveScript,
  databaseScheduleScript,
  databaseSetupScript,
  databaseStack,
  databaseStopScript,
  databaseVolume,
  parseBackupListing,
  type BackupListing,
  type DatabaseTarget,
} from "@/server/deploy/database-scripts";
import { DEFAULT_UNIT_DIR, serverDiscriminator } from "@/server/deploy/layout";
import { ENV_KEY, RESERVED_ENV } from "@/server/deploy/runtime";
import { HttpError, notFound } from "@/server/http";
import { getServerForUser, withServerSession } from "@/server/servers";
import { shellQuote, type NestSession } from "@/server/ssh/connection";
import { serverAddress } from "@/lib/site";

/**
 * One-click Postgres and Redis on a server that can run Docker Compose. Egg creates the container,
 * keeps the password sealed, hands the linked app a connection variable at deploy time, and dumps
 * the data on a schedule. It is one container on one server: no replicas, no failover and no
 * point-in-time recovery. Only the owner of the database manages it.
 */

type ServerRow = typeof schema.servers.$inferSelect;
type ProjectRow = typeof schema.projects.$inferSelect;
type Session = Pick<NestSession, "exec" | "script">;

/** Tests swap the SSH session; everything else goes to the server. */
export type DatabaseDeps = {
  withSession: <T>(server: ServerRow, fn: (session: Session) => Promise<T>) => Promise<T>;
  /** Defaults to the server's capability probe. */
  composeReady?: (session: Session) => Promise<{ ok: boolean; reason: string | null }>;
};

const defaultDeps: DatabaseDeps = { withSession: (server, fn) => withServerSession(server, fn) };

const DEFAULT_ENV: Record<DatabaseEngine, string> = { postgres: "DATABASE_URL", redis: "REDIS_URL" };
/** Loopback ports are taken from here up, per engine, skipping any app's or database's port on the server. */
const PORT_BASE: Record<DatabaseEngine, number> = { postgres: 15432, redis: 16379 };
const PORT_SPAN = 200;
const SETUP_TIMEOUT_MS = 10 * 60_000;
const RESTORE_TIMEOUT_MS = 60 * 60_000;

const envName = z
  .string()
  .trim()
  .max(64)
  .regex(ENV_KEY, "A variable name uses letters, digits and underscores, and does not start with a digit.")
  .refine((key) => !RESERVED_ENV.has(key.toUpperCase()) && !key.startsWith("EGG_"), "That name is set by Egg itself. Choose another, such as DATABASE_URL.");
const backupHour = z.number().int().min(0).max(23).nullable();
const backupKeep = z.number().int().min(1).max(30);

export const createDatabaseInput = z.object({
  serverId: z.string().trim().min(1).max(64),
  engine: z.enum(DATABASE_ENGINES),
  name: z.string().trim().toLowerCase().regex(DATABASE_NAME, "Use up to 30 lowercase letters, digits and hyphens, starting and ending with a letter or digit.").optional(),
  version: z.string().trim().max(10).optional(),
  /** The app that receives the connection variable. */
  projectId: z.string().trim().min(1).max(64).nullable().optional(),
  envName: envName.optional(),
  /** The loopback port on the server. Egg picks a free one when it is not given. */
  hostPort: z.number().int().min(1024).max(65535).refine((p) => p < 20000 || p > 29999, "Ports 20000 to 29999 are kept for previews.").optional(),
  /** Hour (UTC) of the daily dump; null turns scheduled dumps off. Defaults to 3. */
  backupHour: backupHour.optional(),
  backupKeep: backupKeep.optional(),
}).strict();

export const updateDatabaseInput = z.object({
  projectId: z.string().trim().min(1).max(64).nullable().optional(),
  envName: envName.optional(),
  backupHour: backupHour.optional(),
  backupKeep: backupKeep.optional(),
}).strict().refine((v) => Object.values(v).some((x) => x !== undefined), "Send at least one setting to change.");

const restoreDatabaseInput = z.object({
  file: z.string().trim().min(1).max(64),
  confirmName: z.string().max(64),
}).strict();

const deleteDatabaseInput = z.object({
  confirmName: z.string().max(64),
  deleteData: z.boolean().optional(),
}).strict();

export type DatabaseView = {
  id: string;
  name: string;
  engine: DatabaseEngine;
  version: string;
  image: string;
  serverId: string;
  serverAddress: string;
  /** False after the server was disconnected: only Egg's record can be removed then. */
  serverConnected: boolean;
  projectId: string | null;
  projectName: string | null;
  projectSlug: string | null;
  envName: string;
  hostPort: number;
  state: DatabaseRow["state"];
  lastError: string | null;
  stoppedAt: string | null;
  backupHour: number | null;
  backupKeep: number;
  /** The container, volume and folder on the server, so they can be found by hand. */
  container: string;
  volume: string;
  folder: string;
  /** A command for the server's terminal that opens a database shell. No password is needed inside. */
  shellCommand: string;
  createdAt: string;
  updatedAt: string;
};

const passwordContext = (id: string) => `database:${id}`;

function viewOf(row: DatabaseRow, server: Pick<ServerRow, "host" | "nestUsername" | "status">, project: Pick<ProjectRow, "name" | "slug"> | null, home = "~"): DatabaseView {
  const stack = databaseStack(row.name, serverDiscriminator(row.serverId));
  return {
    id: row.id,
    name: row.name,
    engine: row.engine,
    version: row.version,
    image: databaseImage(row.engine, row.version),
    serverId: row.serverId,
    serverAddress: serverAddress(server),
    serverConnected: server.status !== "disconnected",
    projectId: row.projectId,
    projectName: project?.name ?? null,
    projectSlug: project?.slug ?? null,
    envName: row.envName,
    hostPort: row.hostPort,
    state: row.state,
    lastError: row.lastError,
    stoppedAt: row.stoppedAt?.toISOString() ?? null,
    backupHour: row.backupHour,
    backupKeep: row.backupKeep,
    container: stack,
    volume: databaseVolume(stack),
    folder: databaseDir(home, row.name),
    shellCommand: row.engine === "postgres"
      ? `docker exec -it ${stack} psql -U egg app`
      : `docker exec -it ${stack} sh -c 'REDISCLI_AUTH=$(sed -n "s/^requirepass //p" /usr/local/etc/redis/redis.conf) redis-cli'`,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The owner's databases, optionally those linked to one app or limited to a set of apps (a project-scoped token). */
export async function listDatabases(userId: string, filter: { projectId?: string; projectIds?: readonly string[] } = {}): Promise<DatabaseView[]> {
  const db = await getDb();
  const rows = await db
    .select({ row: schema.databases, server: { host: schema.servers.host, nestUsername: schema.servers.nestUsername, status: schema.servers.status }, project: { name: schema.projects.name, slug: schema.projects.slug } })
    .from(schema.databases)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.databases.serverId))
    .leftJoin(schema.projects, eq(schema.projects.id, schema.databases.projectId))
    .where(and(
      eq(schema.databases.userId, userId),
      filter.projectId ? eq(schema.databases.projectId, filter.projectId) : undefined,
      filter.projectIds?.length ? inArray(schema.databases.projectId, [...filter.projectIds]) : undefined,
    ))
    .orderBy(desc(schema.databases.createdAt));
  return rows.map((r) => viewOf(r.row, r.server, r.project?.name ? r.project : null));
}

async function ownedRow(userId: string, id: string) {
  const db = await getDb();
  const row = await db.select().from(schema.databases).where(and(eq(schema.databases.id, id), eq(schema.databases.userId, userId))).get();
  if (!row) throw notFound("Database not found");
  return row;
}

export async function getDatabase(userId: string, id: string): Promise<DatabaseView> {
  const row = await ownedRow(userId, id);
  const view = (await listDatabases(userId)).find((d) => d.id === row.id);
  if (!view) throw notFound("Database not found");
  return view;
}

/** The app a database may be linked to: the owner's own, on the same server. */
async function linkableProject(userId: string, projectId: string, serverId: string) {
  const db = await getDb();
  const project = await db
    .select()
    .from(schema.projects)
    .where(and(eq(schema.projects.id, projectId), eq(schema.projects.userId, userId)))
    .get();
  if (!project) throw notFound("Project not found");
  if (project.serverId !== serverId) throw new HttpError(400, "The app runs on another server. A database can only be linked to an app on its own server.", "validation");
  return project;
}

/** Two databases linked to one app must hand it different variables. */
async function assertEnvNameFree(projectId: string, name: string, exceptId?: string) {
  const db = await getDb();
  const taken = await db
    .select({ id: schema.databases.id, name: schema.databases.name })
    .from(schema.databases)
    .where(and(eq(schema.databases.projectId, projectId), eq(schema.databases.envName, name)));
  const other = taken.find((d) => d.id !== exceptId);
  if (other) throw new HttpError(409, `The database ${other.name} already gives this app ${name}. Choose another variable name.`, "conflict");
}

async function homeOf(session: Session): Promise<string> {
  const res = await session.exec(`printf %s "$HOME"`, { timeoutMs: 20_000 });
  const home = res.stdout.trim();
  if (res.code !== 0 || !home.startsWith("/") || /[\s'"\\]/.test(home)) throw new HttpError(502, "Could not read the home folder on the server.", "ssh");
  return home;
}

function targetOf(row: DatabaseRow, home: string, keep = row.backupKeep): DatabaseTarget {
  return { id: row.id, name: row.name, engine: row.engine, version: row.version, hostPort: row.hostPort, backupKeep: keep, scope: serverDiscriminator(row.serverId), home };
}

function unitDir() {
  return config().UNIT_DIR || DEFAULT_UNIT_DIR;
}

/** Run a script; a non-zero exit becomes an error with the script's own last words. */
async function run(session: Session, script: string, what: string, timeoutMs = SETUP_TIMEOUT_MS) {
  const res = await session.script(script, { timeoutMs });
  if (res.code === 0) return res.stdout;
  const detail = res.stderr.trim().split(/\r?\n/).slice(-4).join(" ").slice(0, 600) || `exit ${res.code}`;
  if (res.code === NOT_RUNNING_EXIT) throw new HttpError(409, "The database is not running. Start it first.", "conflict");
  if (res.code === BUSY_EXIT) throw new HttpError(409, "Another backup or restore of this database is running. Try again in a minute.", "conflict");
  throw Object.assign(new HttpError(502, `${what}: ${detail}`, "ssh"), { exitCode: res.code });
}

async function composeReady(session: Session) {
  const caps = await probeTargetCapabilities(session);
  return { ok: caps.docker.composeAvailable, reason: caps.docker.reason };
}

/** A free loopback port for this engine on the server: not an app's, not another database's. */
async function pickPort(tx: Parameters<Parameters<Db["transaction"]>[0]>[0], serverId: string, engine: DatabaseEngine, wanted?: number) {
  const apps = await tx
    .select({ port: schema.projects.port, listenPort: schema.projects.listenPort })
    .from(schema.projects)
    .where(eq(schema.projects.serverId, serverId));
  const dbs = await tx.select({ port: schema.databases.hostPort }).from(schema.databases).where(eq(schema.databases.serverId, serverId));
  const used = new Set<number>([...apps.flatMap((a) => [a.port, a.listenPort ?? 0]), ...dbs.map((d) => d.port)]);
  if (wanted !== undefined) {
    if (used.has(wanted)) throw new HttpError(409, `Port ${wanted} is already used by an app or a database on this server.`, "conflict");
    return wanted;
  }
  for (let port = PORT_BASE[engine]; port < PORT_BASE[engine] + PORT_SPAN; port++) if (!used.has(port)) return port;
  throw new HttpError(409, "No free port is left for another database on this server. Remove one first.", "conflict");
}

function defaultName(engine: DatabaseEngine, project: ProjectRow | null) {
  const suffix = engine === "postgres" ? "db" : "redis";
  if (!project) return engine;
  return `${project.slug.slice(0, 29 - suffix.length).replace(/-+$/, "")}-${suffix}`;
}

/** Create the database on the server, start it, and schedule its dumps. */
export async function createDatabase(userId: string, raw: unknown, deps: DatabaseDeps = defaultDeps): Promise<DatabaseView> {
  await assertAccountCanWrite(userId);
  const input = createDatabaseInput.parse(raw);
  const server = await getServerForUser(userId, input.serverId);
  const project = input.projectId ? await linkableProject(userId, input.projectId, server.id) : null;
  const version = input.version ?? DATABASE_VERSIONS[input.engine][0];
  if (!DATABASE_VERSIONS[input.engine].includes(version)) {
    throw new HttpError(400, `Choose a supported version: ${DATABASE_VERSIONS[input.engine].join(", ")}.`, "validation");
  }
  const name = input.name ?? defaultName(input.engine, project);
  if (!DATABASE_NAME.test(name)) throw new HttpError(400, "Give the database a name of lowercase letters, digits and hyphens.", "validation");
  const env = input.envName ?? DEFAULT_ENV[input.engine];
  if (project) await assertEnvNameFree(project.id, env);

  const db = await getDb();
  const id = newId();
  const now = new Date();
  // A password like a generated secret: 32 base64url characters, sealed for this row only.
  const password = randomBytes(24).toString("base64url");
  const row: DatabaseRow = await withLockRetry(() => db.transaction(async (tx) => {
    const hostPort = await pickPort(tx, server.id, input.engine, input.hostPort);
    const values = {
      id, userId, serverId: server.id, projectId: project?.id ?? null, name, engine: input.engine, version,
      passwordEnc: seal(password, passwordContext(id)), hostPort, envName: env,
      backupHour: input.backupHour === undefined ? 3 : input.backupHour, backupKeep: input.backupKeep ?? 7,
      state: "creating" as const, lastError: null, stoppedAt: null, createdAt: now, updatedAt: now,
    };
    await tx.insert(schema.databases).values(values).catch((err: unknown) => {
      if (isUniqueViolation(err)) throw new HttpError(409, `A database called ${name}, or one on port ${hostPort}, is already on this server. Choose another name.`, "conflict");
      throw err;
    });
    return values;
  }));

  // Until the setup script runs, nothing exists on the server and a failure leaves no record behind.
  let touched = false;
  try {
    await deps.withSession(server, async (session) => {
      const ready = await (deps.composeReady ?? composeReady)(session);
      if (!ready.ok) {
        throw new HttpError(400, `This server cannot run a database: ${ready.reason ?? "Docker Compose is not available."}`, "validation");
      }
      const home = await homeOf(session);
      touched = true;
      await run(session, databaseSetupScript(targetOf(row, home), password, { up: true, fresh: true }), "The database could not be created");
      await run(session, databaseScheduleScript(targetOf(row, home), unitDir(), row.backupHour), "The backup schedule could not be set");
    });
  } catch (err) {
    const volumeExists = (err as { exitCode?: number }).exitCode === VOLUME_EXISTS_EXIT;
    if (!touched || volumeExists) {
      // Nothing exists on the server, so there is nothing to keep a record of.
      await db.delete(schema.databases).where(eq(schema.databases.id, id));
      if (volumeExists) throw new HttpError(409, err instanceof Error ? err.message.replace(/^[^:]*: /, "") : "A data volume with this name already exists.", "conflict");
    } else {
      await db.update(schema.databases)
        .set({ state: "failed", lastError: err instanceof Error ? err.message.slice(0, 600) : "The database could not be created.", updatedAt: new Date() })
        .where(eq(schema.databases.id, id));
    }
    throw err;
  }
  await db.update(schema.databases).set({ state: "running", lastError: null, updatedAt: new Date() }).where(eq(schema.databases.id, id));
  await audit(userId, "database.create", project?.id ?? null, { name, engine: input.engine, version });
  return getDatabase(userId, id);
}

async function withDatabaseSession<T>(row: DatabaseRow, deps: DatabaseDeps, fn: (session: Session, target: DatabaseTarget, password: string) => Promise<T>): Promise<T> {
  const db = await getDb();
  const server = await db.select().from(schema.servers).where(eq(schema.servers.id, row.serverId)).get();
  if (!server) throw notFound("Server not found");
  let password: string;
  try {
    password = open(row.passwordEnc, passwordContext(row.id));
  } catch {
    throw new HttpError(500, "The database password cannot be read with this Egg's current secret key.", "internal");
  }
  return deps.withSession(server, async (session) => fn(session, targetOf(row, await homeOf(session)), password));
}

/** Start a stopped (or failed) database. Only this, and creating it, ever runs the container. */
export async function startDatabase(userId: string, id: string, deps: DatabaseDeps = defaultDeps): Promise<DatabaseView> {
  await assertAccountCanWrite(userId);
  const row = await ownedRow(userId, id);
  const db = await getDb();
  let started = false;
  try {
    await withDatabaseSession(row, deps, async (session, target, password) => {
      await run(session, databaseSetupScript(target, password, { up: true, fresh: false }), "The database could not be started");
      started = true;
      // A first setup that failed never got as far as the timer.
      await run(session, databaseScheduleScript(target, unitDir(), row.backupHour), "The database runs, but its backup schedule could not be set");
    });
  } catch (err) {
    // A database that once ran keeps its state, so its app still gets the variable at the next deploy.
    await db.update(schema.databases)
      .set({
        ...(started ? { stoppedAt: null } : {}),
        state: started ? "running" : row.state === "creating" ? "failed" : row.state,
        lastError: err instanceof Error ? err.message.slice(0, 600) : "The database could not be started.",
        updatedAt: new Date(),
      })
      .where(eq(schema.databases.id, row.id));
    throw err;
  }
  await db.update(schema.databases).set({ state: "running", stoppedAt: null, lastError: null, updatedAt: new Date() }).where(eq(schema.databases.id, row.id));
  await audit(userId, "database.start", row.projectId, { name: row.name });
  return getDatabase(userId, id);
}

/** Stop the container. It stays stopped across server restarts until someone presses Start. */
export async function stopDatabase(userId: string, id: string, deps: DatabaseDeps = defaultDeps): Promise<DatabaseView> {
  await assertAccountCanWrite(userId);
  const row = await ownedRow(userId, id);
  await withDatabaseSession(row, deps, (session, target) => run(session, databaseStopScript(target), "The database could not be stopped", 120_000));
  const db = await getDb();
  await db.update(schema.databases).set({ state: "stopped", stoppedAt: new Date(), updatedAt: new Date() }).where(eq(schema.databases.id, row.id));
  await audit(userId, "database.stop", row.projectId, { name: row.name });
  return getDatabase(userId, id);
}

/** Link or unlink an app, rename its variable, or change the dump schedule. Linking applies at the app's next deploy. */
export async function updateDatabase(userId: string, id: string, raw: unknown, deps: DatabaseDeps = defaultDeps): Promise<DatabaseView> {
  await assertAccountCanWrite(userId);
  const input = updateDatabaseInput.parse(raw);
  const row = await ownedRow(userId, id);
  const projectId = input.projectId === undefined ? row.projectId : input.projectId;
  if (projectId && projectId !== row.projectId) await linkableProject(userId, projectId, row.serverId);
  const env = input.envName ?? row.envName;
  if (projectId && (projectId !== row.projectId || env !== row.envName)) await assertEnvNameFree(projectId, env, row.id);
  const scheduleChanged = (input.backupHour !== undefined && input.backupHour !== row.backupHour) || (input.backupKeep !== undefined && input.backupKeep !== row.backupKeep);
  const next = { ...row, backupHour: input.backupHour === undefined ? row.backupHour : input.backupHour, backupKeep: input.backupKeep ?? row.backupKeep };
  if (scheduleChanged) {
    // The kept count lives in backup.sh and the hour in the timer, so both are written again.
    await withDatabaseSession(next, deps, async (session, target, password) => {
      await run(session, databaseSetupScript(target, password, { up: false, fresh: false }), "The backup settings could not be saved");
      await run(session, databaseScheduleScript(target, unitDir(), next.backupHour), "The backup schedule could not be set");
    });
  }
  const db = await getDb();
  await db.update(schema.databases)
    .set({ projectId, envName: env, backupHour: next.backupHour, backupKeep: next.backupKeep, updatedAt: new Date() })
    .where(eq(schema.databases.id, row.id));
  await audit(userId, "database.update", projectId ?? row.projectId, {
    name: row.name,
    ...(input.projectId !== undefined ? { linked: projectId !== null } : {}),
    ...(input.envName !== undefined ? { envName: env } : {}),
    ...(scheduleChanged ? { backupHour: next.backupHour, backupKeep: next.backupKeep } : {}),
  });
  return getDatabase(userId, id);
}

export async function listDatabaseBackups(userId: string, id: string, deps: DatabaseDeps = defaultDeps): Promise<BackupListing> {
  const row = await ownedRow(userId, id);
  return withDatabaseSession(row, deps, async (session, target) =>
    parseBackupListing(await run(session, databaseBackupsScript(target), "The dumps could not be listed", 60_000)));
}

/** Dump the database now, with the same script the daily timer runs. Returns the new dump's file name. */
export async function backupDatabase(userId: string, id: string, deps: DatabaseDeps = defaultDeps): Promise<{ file: string }> {
  await assertAccountCanWrite(userId);
  const row = await ownedRow(userId, id);
  const out = await withDatabaseSession(row, deps, (session, target) =>
    run(session, `exec /bin/bash ${shellQuote(`${databaseDir(target.home, target.name)}/backup.sh`)}\n`, "The dump failed", RESTORE_TIMEOUT_MS));
  const file = out.trim().split(/\r?\n/).pop() ?? "";
  if (!BACKUP_FILE.test(file)) throw new HttpError(502, "The dump finished but did not report its file name.", "ssh");
  await audit(userId, "database.backup", row.projectId, { name: row.name, file });
  return { file };
}

/**
 * Replace the database's data with one dump. `confirmName` must be the database's name. The
 * current data is dumped first (the restore script refuses to go on if that fails), so a restore
 * can be undone by restoring that dump.
 */
export async function restoreDatabase(userId: string, id: string, raw: unknown, deps: DatabaseDeps = defaultDeps): Promise<{ restored: string; safetyDump: string | null }> {
  const input = restoreDatabaseInput.parse(raw);
  await assertAccountCanWrite(userId);
  const row = await ownedRow(userId, id);
  if (input.confirmName !== row.name) throw new HttpError(400, "Confirmation must exactly match the database name.", "confirmation_failed");
  if (!BACKUP_FILE.test(input.file) || !input.file.startsWith(`${row.engine}-`)) throw new HttpError(400, "Choose one of this database's dumps.", "validation");
  if (row.stoppedAt) throw new HttpError(409, "The database is stopped. Start it first; a restore never starts it for you.", "conflict");
  const out = await withDatabaseSession(row, deps, (session, target) =>
    run(session, `exec /bin/bash ${shellQuote(`${databaseDir(target.home, target.name)}/restore.sh`)} ${shellQuote(input.file)}\n`, "The restore failed", RESTORE_TIMEOUT_MS));
  const safety = /Saved the current data as (\S+)/.exec(out)?.[1] ?? null;
  await audit(userId, "database.restore", row.projectId, { name: row.name, file: input.file, safetyDump: safety });
  return { restored: input.file, safetyDump: safety };
}

/**
 * Remove the database from the server and from Egg. The data volume and the dumps are kept unless
 * `deleteData` is true, and either way `confirmName` must be the database's exact name.
 */
export async function deleteDatabase(userId: string, id: string, raw: unknown, deps: DatabaseDeps = defaultDeps) {
  const input = deleteDatabaseInput.parse(raw);
  await assertAccountCanWrite(userId);
  const row = await ownedRow(userId, id);
  if (input.confirmName !== row.name) throw new HttpError(400, "Confirmation must exactly match the database name.", "confirmation_failed");
  const deleteData = input.deleteData === true;
  const db = await getDb();
  const server = await db.select({ status: schema.servers.status }).from(schema.servers).where(eq(schema.servers.id, row.serverId)).get();
  // A disconnected server cannot be asked for anything, and may be gone for good. Its record must not be stuck.
  const forget = server?.status === "disconnected";
  if (forget && deleteData) throw new HttpError(409, "The server is disconnected, so its data cannot be deleted from here. Connect it again, or remove only Egg's record.", "disconnected");
  const out = forget
    ? "Removed Egg's record. Nothing on the server was touched."
    : await withDatabaseSession(row, deps, (session, target) =>
      run(session, databaseRemoveScript(target, unitDir(), deleteData), "The database could not be removed", 180_000));
  await db.delete(schema.databases).where(eq(schema.databases.id, row.id));
  await audit(userId, "database.delete", row.projectId, { name: row.name, deleteData });
  const stack = databaseStack(row.name, serverDiscriminator(row.serverId));
  return { deleted: true, dataDeleted: deleteData, keptVolume: deleteData ? null : databaseVolume(stack), message: out.trim().split(/\r?\n/).pop() ?? "" };
}

/**
 * What a production deploy of `project` gets from its linked databases: the connection variables,
 * and for a container app the networks its container joins. A container reaches the database by
 * its container name on that network; an app that runs directly on the server reaches 127.0.0.1.
 * A database that never started has no network yet, so it is left out with a note for the log.
 */
export async function linkedDatabaseEnv(project: Pick<ProjectRow, "id" | "userId" | "deploymentMode">) {
  const db = await getDb();
  const rows = await db
    .select()
    .from(schema.databases)
    .where(and(eq(schema.databases.projectId, project.id), eq(schema.databases.userId, project.userId)));
  const env: Record<string, string> = {};
  const networks: string[] = [];
  const notes: string[] = [];
  const container = project.deploymentMode !== "native";
  for (const row of rows) {
    if (row.state === "creating" || row.state === "failed") {
      notes.push(`The database ${row.name} has not started yet, so ${row.envName} is not set. Start it, then deploy again.`);
      continue;
    }
    let password: string;
    try {
      password = open(row.passwordEnc, passwordContext(row.id));
    } catch {
      notes.push(`The password of the database ${row.name} cannot be read, so ${row.envName} is not set.`);
      continue;
    }
    const stack = databaseStack(row.name, serverDiscriminator(row.serverId));
    env[row.envName] = container
      ? connectionUrl(row.engine, password, stack, ENGINE_PORT[row.engine])
      : connectionUrl(row.engine, password, "127.0.0.1", row.hostPort);
    if (container) networks.push(databaseNetwork(stack));
    notes.push(`${row.envName} comes from the database ${row.name}${row.stoppedAt ? " (stopped: start it so the app can connect)" : ""}.`);
  }
  return { env, networks, notes };
}
