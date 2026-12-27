import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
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
  KEPT_EARLIER_DATA,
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
import { servicePortsForProject } from "@/server/service-config";
import { shellQuote, type NestSession } from "@/server/ssh/connection";
import { serverAddress } from "@/lib/site";
import { backupStorage } from "@/server/db-backup";
import { S3Error, deleteObject, downloadFile, listObjects, uploadFile, type S3Config } from "../../scripts/s3-lib.mjs";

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
  /** The S3 calls of off-server copies. Defaults to the BACKUP_S3_* storage; tests swap them. */
  offsite?: Partial<OffsiteDeps>;
};

/** The storage calls behind off-server copies. */
export type OffsiteDeps = {
  storage: () => S3Config;
  upload: (config: S3Config, name: string, file: string) => Promise<unknown>;
  download: (config: S3Config, name: string, destination: string) => Promise<void>;
  list: (config: S3Config) => Promise<{ key: string; size: number; modified: string }[]>;
  remove: (config: S3Config, name: string) => Promise<void>;
};

const defaultDeps: DatabaseDeps = { withSession: (server, fn) => withServerSession(server, fn) };
const defaultOffsite: OffsiteDeps = { storage: () => backupStorage(process.env), upload: uploadFile, download: downloadFile, list: listObjects, remove: deleteObject };
const offsiteOf = (deps: DatabaseDeps): OffsiteDeps => ({ ...defaultOffsite, ...deps.offsite });
/** One object per dump, under the database's own folder. Only Egg reads or writes these keys. */
const offsiteFolder = (databaseId: string) => `databases/${databaseId}/`;
const offsiteKey = (databaseId: string, file: string) => `${offsiteFolder(databaseId)}${file}`;
const errorText = (err: unknown) => (err instanceof Error ? err.message.slice(0, 600) : "The copy failed.");

export type OffsiteResult = { copied: string[]; failed: { file: string; error: string }[] };
export type OffsiteCopy = { file: string; sizeBytes: number; createdAt: string };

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
  /** Also copy each verified dump to the S3 storage. Needs the BACKUP_S3_* settings. Off by default. */
  offsiteBackups: z.boolean().optional(),
}).strict();

export const updateDatabaseInput = z.object({
  projectId: z.string().trim().min(1).max(64).nullable().optional(),
  envName: envName.optional(),
  backupHour: backupHour.optional(),
  backupKeep: backupKeep.optional(),
  offsiteBackups: z.boolean().optional(),
}).strict().refine((v) => Object.values(v).some((x) => x !== undefined), "Send at least one setting to change.");

const restoreDatabaseInput = z.object({
  file: z.string().trim().min(1).max(64),
  confirmName: z.string().max(64),
  /** "offsite" downloads the copy from S3 and puts it back on the server first. */
  source: z.enum(["server", "offsite"]).optional(),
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
  /** Each verified dump is also copied to S3, when the server has S3 storage set up. */
  offsiteBackups: boolean;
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
    offsiteBackups: row.offsiteBackups,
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

/** A free loopback port for this engine on the server: not one of an app's, not another database's. */
async function pickPort(tx: Parameters<Parameters<Db["transaction"]>[0]>[0], serverId: string, engine: DatabaseEngine, wanted?: number) {
  const apps = await tx
    .select()
    .from(schema.projects)
    .where(eq(schema.projects.serverId, serverId));
  const dbs = await tx.select({ port: schema.databases.hostPort }).from(schema.databases).where(eq(schema.databases.serverId, serverId));
  const used = new Set<number>([...apps.flatMap((a) => [a.port, a.listenPort ?? 0, ...servicePortsForProject(a).map((p) => p.servicePort)]), ...dbs.map((d) => d.port)]);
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
  // Refuse before anything is created on the server, when the copies cannot be made.
  if (input.offsiteBackups) offsiteOf(deps).storage();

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
      offsiteBackups: input.offsiteBackups ?? false,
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

/** A first setup that failed or was cut off may never have checked for another database's volume. */
const neverRan = (row: DatabaseRow) => row.state === "failed" || row.state === "creating";

/**
 * Nothing else may change the server while createDatabase runs: a delete would remove the record of a
 * container that then starts anyway. A row left "creating" by a restart of Egg can be changed once no
 * setup can still be running.
 */
function assertNotBeingSetUp(row: DatabaseRow) {
  if (row.state === "creating" && Date.now() - row.createdAt.getTime() < 2 * SETUP_TIMEOUT_MS) {
    throw new HttpError(409, "The database is still being set up. Try again when it has finished.", "conflict");
  }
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
  assertNotBeingSetUp(row);
  const db = await getDb();
  let started = false;
  try {
    await withDatabaseSession(row, deps, async (session, target, password) => {
      await run(session, databaseSetupScript(target, password, { up: true, fresh: neverRan(row) }), "The database could not be started");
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
  assertNotBeingSetUp(row);
  await withDatabaseSession(row, deps, (session, target) => run(session, databaseStopScript(target), "The database could not be stopped", 120_000));
  const db = await getDb();
  await db.update(schema.databases)// A database that never ran keeps that state, so Start still checks whose volume it would use.
    .set({ state: neverRan(row) ? row.state : "stopped", stoppedAt: new Date(), updatedAt: new Date() }).where(eq(schema.databases.id, row.id));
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
  if (input.offsiteBackups && !row.offsiteBackups) offsiteOf(deps).storage();
  const scheduleChanged = (input.backupHour !== undefined && input.backupHour !== row.backupHour) || (input.backupKeep !== undefined && input.backupKeep !== row.backupKeep);
  const next = { ...row, backupHour: input.backupHour === undefined ? row.backupHour : input.backupHour, backupKeep: input.backupKeep ?? row.backupKeep };
  if (scheduleChanged) {
    assertNotBeingSetUp(row);
    // The kept count lives in backup.sh and the hour in the timer, so both are written again.
    await withDatabaseSession(next, deps, async (session, target, password) => {
      await run(session, databaseSetupScript(target, password, { up: false, fresh: neverRan(row) }), "The backup settings could not be saved");
      await run(session, databaseScheduleScript(target, unitDir(), next.backupHour), "The backup schedule could not be set");
    });
  }
  const db = await getDb();
  await db.update(schema.databases)
    .set({ projectId, envName: env, backupHour: next.backupHour, backupKeep: next.backupKeep, offsiteBackups: input.offsiteBackups ?? row.offsiteBackups, updatedAt: new Date() })
    .where(eq(schema.databases.id, row.id));
  await audit(userId, "database.update", projectId ?? row.projectId, {
    name: row.name,
    ...(input.projectId !== undefined ? { linked: projectId !== null } : {}),
    ...(input.envName !== undefined ? { envName: env } : {}),
    ...(scheduleChanged ? { backupHour: next.backupHour, backupKeep: next.backupKeep } : {}),
    ...(input.offsiteBackups !== undefined ? { offsiteBackups: input.offsiteBackups } : {}),
  });
  return getDatabase(userId, id);
}

export async function listDatabaseBackups(userId: string, id: string, deps: DatabaseDeps = defaultDeps): Promise<BackupListing> {
  const row = await ownedRow(userId, id);
  return withDatabaseSession(row, deps, async (session, target) =>
    parseBackupListing(await run(session, databaseBackupsScript(target), "The dumps could not be listed", 60_000)));
}

/** Dump the database now, with the same script the daily timer runs. Returns the new dump's file name. */
export async function backupDatabase(userId: string, id: string, deps: DatabaseDeps = defaultDeps): Promise<{ file: string; offsite: OffsiteResult | null }> {
  await assertAccountCanWrite(userId);
  const row = await ownedRow(userId, id);
  const out = await withDatabaseSession(row, deps, (session, target) =>
    run(session, `exec /bin/bash ${shellQuote(`${databaseDir(target.home, target.name)}/backup.sh`)}\n`, "The dump failed", RESTORE_TIMEOUT_MS));
  const file = out.trim().split(/\r?\n/).pop() ?? "";
  if (!BACKUP_FILE.test(file)) throw new HttpError(502, "The dump finished but did not report its file name.", "ssh");
  // The dump is verified and stays on the server whatever happens to its copy.
  const offsite = row.offsiteBackups ? await offsiteAfterDump(row, file, deps) : null;
  await audit(userId, "database.backup", row.projectId, { name: row.name, file });
  return { file, offsite };
}

/**
 * Replace the database's data with one dump. `confirmName` must be the database's name. The
 * current data is dumped first (the restore script refuses to go on if that fails), so a restore
 * can be undone by restoring that dump.
 */
export async function restoreDatabase(
  userId: string,
  id: string,
  raw: unknown,
  deps: DatabaseDeps = defaultDeps
): Promise<{ restored: string; safetyDump: string | null; source: "server" | "offsite" }> {
  const input = restoreDatabaseInput.parse(raw);
  await assertAccountCanWrite(userId);
  const row = await ownedRow(userId, id);
  if (input.confirmName !== row.name) throw new HttpError(400, "Confirmation must exactly match the database name.", "confirmation_failed");
  if (!BACKUP_FILE.test(input.file) || !input.file.startsWith(`${row.engine}-`)) throw new HttpError(400, "Choose one of this database's dumps.", "validation");
  if (row.stoppedAt) throw new HttpError(409, "The database is stopped. Start it first; a restore never starts it for you.", "conflict");
  const source = input.source ?? "server";
  // The S3 copy is read in full before the server is touched, so a failed download changes nothing.
  const fetched = source === "offsite" ? await fetchOffsiteDump(row.id, input.file, deps) : null;
  try {
    const out = await withDatabaseSession(row, deps, async (session, target) => {
      if (fetched) await stageDump(session, target, input.file, fetched.file);
      return run(session, `exec /bin/bash ${shellQuote(`${databaseDir(target.home, target.name)}/restore.sh`)} ${shellQuote(input.file)}\n`, "The restore failed", RESTORE_TIMEOUT_MS);
    });
    const safety = /Saved the current data as (\S+)/.exec(out)?.[1] ?? null;
    await audit(userId, "database.restore", row.projectId, { name: row.name, file: input.file, source, safetyDump: safety });
    return { restored: input.file, safetyDump: safety, source };
  } finally {
    if (fetched) await rm(fetched.dir, { recursive: true, force: true }).catch(() => {});
  }
}

/* ---------- Off-server copies ----------
 * Each verified dump can be copied to the S3 storage the BACKUP_S3_* settings name. The bytes pass
 * through Egg: the server's `cat` streams into a temporary file here, and the upload is signed here.
 * Nothing is written to the server that could reach the storage, so the storage keys never leave Egg.
 * A copy is keyed by its database and dump name, and only the owner's requests reach that folder.
 */

/** Put one S3 copy back on the server, with its original time, so the server's newest-first pruning stays right. */
async function stageDump(session: Session, target: DatabaseTarget, file: string, local: string): Promise<void> {
  const folder = `${databaseDir(target.home, target.name)}/backups`;
  const partial = `.offsite-${file}.partial`;
  const stamp = /-(\d{8})-(\d{2})(\d{2})(\d{2})\./.exec(file);
  if (!stamp) throw new HttpError(400, "Choose one of this database's dumps.", "validation");
  const when = `${stamp[1]}${stamp[2]}${stamp[3]}.${stamp[4]}`;
  const abort = new AbortController();
  const { size } = await stat(local);
  const source = createReadStream(local);
  source.once("error", () => abort.abort());
  const res = await session.exec(
    `umask 077 && mkdir -p ${shellQuote(folder)} && cd ${shellQuote(folder)} && { cat > ${shellQuote(partial)} && [ "$(wc -c < ${shellQuote(partial)})" -eq ${size} ] && TZ=UTC touch -t ${when} ${shellQuote(partial)} && mv -f ${shellQuote(partial)} ${shellQuote(file)}; } || { rm -f ${shellQuote(partial)}; exit 1; }`,
    { stdinStream: source, signal: abort.signal, timeoutMs: RESTORE_TIMEOUT_MS }
  );
  if (res.code !== 0) throw new HttpError(502, "The copy could not be put back on the server, so nothing was restored.", "ssh");
}

/** Download one S3 copy into a new temporary folder. The caller removes `dir`. */
async function fetchOffsiteDump(databaseId: string, file: string, deps: DatabaseDeps): Promise<{ dir: string; file: string }> {
  const o = offsiteOf(deps);
  const storage = o.storage();
  const dir = await mkdtemp(path.join(tmpdir(), "egg-dbrestore-"));
  const local = path.join(dir, file);
  try {
    await o.download(storage, offsiteKey(databaseId, file), local);
    return { dir, file: local };
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    if (err instanceof S3Error && err.status === 404) throw notFound("That copy is not in S3.");
    throw new HttpError(502, `The copy could not be read: ${errorText(err)}`, "backup_failed");
  }
}

/** The copies this database has in S3, newest first. Reads only the database's own folder. */
async function offsiteCopiesOf(storage: S3Config, o: OffsiteDeps, databaseId: string): Promise<OffsiteCopy[]> {
  const folder = `${storage.prefix}${offsiteFolder(databaseId)}`;
  const objects = await o.list({ ...storage, prefix: folder });
  return objects
    .filter((object) => object.key.startsWith(folder) && BACKUP_FILE.test(object.key.slice(folder.length)))
    .map((object) => ({ file: object.key.slice(folder.length), sizeBytes: object.size, createdAt: object.modified }))
    .sort((a, b) => (a.file < b.file ? 1 : a.file > b.file ? -1 : 0));
}

/** The most one S3 upload can take. A larger dump is refused before any of it is read from the server. */
const MAX_OFFSITE_BYTES = 5 * 1024 * 1024 * 1024;

/** Copy one dump: stream it off the server to a temporary file, check its size, then upload it. */
async function copyOneDump(
  session: Session,
  target: DatabaseTarget,
  databaseId: string,
  storage: S3Config,
  o: OffsiteDeps,
  dump: { file: string; sizeBytes: number }
): Promise<void> {
  // The server reports the size and sends the bytes, so neither may decide how much of Egg's disk is used.
  if (dump.sizeBytes > MAX_OFFSITE_BYTES) throw new Error("The dump is larger than 5 GiB, the most one S3 upload can take.");
  const dir = await mkdtemp(path.join(tmpdir(), "egg-dbcopy-"));
  const local = path.join(dir, dump.file);
  const changed = "The dump changed while it was being copied, so nothing was stored.";
  let received = 0;
  const sink = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      received += chunk.length;
      if (received > dump.sizeBytes) done(new Error(changed));
      else done(null, chunk);
    },
  });
  try {
    const abort = new AbortController();
    const written = pipeline(sink, createWriteStream(local, { flags: "wx", mode: 0o600 }));
    // A refused byte or a failed write stops the command; the reason is thrown from `written`.
    written.catch(() => abort.abort());
    const res = await session
      .exec(`cat ${shellQuote(`${databaseDir(target.home, target.name)}/backups/${dump.file}`)}`, {
        stdoutSink: sink,
        signal: abort.signal,
        timeoutMs: RESTORE_TIMEOUT_MS,
      })
      .catch((err: unknown) => {
        throw received > dump.sizeBytes ? new Error(changed) : err;
      });
    sink.end();
    await written;
    if (res.code !== 0) throw new Error("The dump could not be read from the server.");
    const { size } = await stat(local);
    if (size !== dump.sizeBytes) throw new Error(changed);
    await o.upload(storage, offsiteKey(databaseId, dump.file), local);
    // The database may have been deleted, and its folder emptied, while this dump was on its way.
    const db = await getDb();
    const kept = await db.select({ id: schema.databases.id }).from(schema.databases).where(eq(schema.databases.id, databaseId)).get();
    // Only this dump goes: the other copies were kept on purpose, or are already queued for removal.
    if (!kept) {
      await o.remove(storage, offsiteKey(databaseId, dump.file));
      throw new Error("The database was deleted during the copy, so this copy was removed again.");
    }
  } finally {
    sink.destroy();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Copy the server's dumps that are not in S3 yet (or only those named in `only`). A failed copy is reported, and its dump stays on the server. */
async function copyToOffsite(
  session: Session,
  target: DatabaseTarget,
  databaseId: string,
  storage: S3Config,
  o: OffsiteDeps,
  only?: readonly string[]
): Promise<OffsiteResult> {
  const listing = parseBackupListing(await run(session, databaseBackupsScript(target), "The dumps could not be listed", 60_000));
  const have = new Set((await offsiteCopiesOf(storage, o, databaseId)).map((copy) => copy.file));
  const result: OffsiteResult = { copied: [], failed: [] };
  for (const dump of listing.backups) {
    if (have.has(dump.file) || (only && !only.includes(dump.file))) continue;
    try {
      await copyOneDump(session, target, databaseId, storage, o, dump);
      result.copied.push(dump.file);
    } catch (err) {
      result.failed.push({ file: dump.file, error: errorText(err) });
    }
  }
  return result;
}

/** After a dump: copy that dump. A storage or SSH problem is reported with the dump, never thrown past it. */
async function offsiteAfterDump(row: DatabaseRow, file: string, deps: DatabaseDeps): Promise<OffsiteResult> {
  const o = offsiteOf(deps);
  try {
    const storage = o.storage();
    return await withDatabaseSession(row, deps, (session, target) => copyToOffsite(session, target, row.id, storage, o, [file]));
  } catch (err) {
    return { copied: [], failed: [{ file, error: errorText(err) }] };
  }
}

/** The copies this database has in S3. `problem` says why there are none when the storage is not set up. */
export async function listOffsiteCopies(
  userId: string,
  id: string,
  deps: DatabaseDeps = defaultDeps
): Promise<{ enabled: boolean; configured: boolean; problem: string | null; copies: OffsiteCopy[] }> {
  const row = await ownedRow(userId, id);
  const o = offsiteOf(deps);
  let storage: S3Config;
  try {
    storage = o.storage();
  } catch (err) {
    return { enabled: row.offsiteBackups, configured: false, problem: errorText(err), copies: [] };
  }
  return { enabled: row.offsiteBackups, configured: true, problem: null, copies: await offsiteCopiesOf(storage, o, row.id) };
}

/** Copy the server's dumps to S3 now. Needs off-server copies turned on for this database. */
export async function copyDatabaseOffsite(userId: string, id: string, deps: DatabaseDeps = defaultDeps): Promise<OffsiteResult> {
  await assertAccountCanWrite(userId);
  const row = await ownedRow(userId, id);
  if (!row.offsiteBackups) throw new HttpError(409, "Off-server copies are off for this database. Turn them on first.", "conflict");
  const o = offsiteOf(deps);
  const storage = o.storage();
  const result = await withDatabaseSession(row, deps, (session, target) => copyToOffsite(session, target, row.id, storage, o));
  await audit(userId, "database.offsite_copy", row.projectId, { name: row.name, copied: result.copied.length, failed: result.failed.length });
  return result;
}

/**
 * Delete the S3 copies of deleted databases (one, or every one still queued), only ever inside that
 * database's own folder. A failure is logged and stays queued, so the next scheduled pass retries it.
 */
export async function purgeDeletedDatabaseCopies(deps: DatabaseDeps = defaultDeps, databaseId?: string): Promise<{ databaseId: string; status: "deleted" | "pending" | "none" }[]> {
  const db = await getDb();
  const queued = await db
    .select()
    .from(schema.databaseOffsitePurges)
    .where(databaseId ? eq(schema.databaseOffsitePurges.databaseId, databaseId) : undefined);
  const results: { databaseId: string; status: "deleted" | "pending" | "none" }[] = [];
  const o = offsiteOf(deps);
  for (const row of queued) {
    const entry = eq(schema.databaseOffsitePurges.databaseId, row.databaseId);
    let storage: S3Config;
    try {
      storage = o.storage();
    } catch (err) {
      // Kept for when the storage is set up. A database that never had copies on is not worth a warning.
      if (row.hadOffsite) console.warn(`S3 copies of deleted database ${row.databaseId} were not removed: ${errorText(err)}`);
      results.push({ databaseId: row.databaseId, status: row.hadOffsite ? "pending" : "none" });
      continue;
    }
    try {
      const folder = `${storage.prefix}${offsiteFolder(row.databaseId)}`;
      const objects = (await o.list({ ...storage, prefix: folder })).filter((object) => object.key.startsWith(folder));
      for (const object of objects) await o.remove(storage, object.key.slice(storage.prefix.length));
      await db.delete(schema.databaseOffsitePurges).where(entry);
      results.push({ databaseId: row.databaseId, status: objects.length > 0 || row.hadOffsite ? "deleted" : "none" });
    } catch (err) {
      const message = errorText(err);
      console.warn(`S3 copies of deleted database ${row.databaseId} could not be removed (attempt ${row.attempts + 1}): ${message}`);
      await db.update(schema.databaseOffsitePurges).set({ attempts: row.attempts + 1, lastError: message }).where(entry);
      results.push({ databaseId: row.databaseId, status: "pending" });
    }
  }
  return results;
}

/**
 * Scheduled: copy the dumps of every running database with off-server copies on, that are not in
 * S3 yet. Each database is tried on its own, so one that cannot be reached does not hold up the rest.
 */
export async function runScheduledDatabaseOffsiteCopies(deps: DatabaseDeps = defaultDeps): Promise<{ databaseId: string; status: "completed" | "failed"; error?: string }[]> {
  await purgeDeletedDatabaseCopies(deps);
  const db = await getDb();
  const rows = await db
    .select()
    .from(schema.databases)
    .where(and(eq(schema.databases.offsiteBackups, true), eq(schema.databases.state, "running"), isNull(schema.databases.stoppedAt)));
  if (rows.length === 0) return [];
  const o = offsiteOf(deps);
  let storage: S3Config;
  try {
    storage = o.storage();
  } catch (err) {
    console.warn(`Off-server database copies were skipped: ${errorText(err)}`);
    return [];
  }
  const results: { databaseId: string; status: "completed" | "failed"; error?: string }[] = [];
  for (const row of rows) {
    try {
      const result = await withDatabaseSession(row, deps, (session, target) => copyToOffsite(session, target, row.id, storage, o));
      for (const failure of result.failed) console.warn(`Off-server copy of ${failure.file} for database ${row.id} failed: ${failure.error}`);
      results.push(result.failed.length ? { databaseId: row.id, status: "failed", error: result.failed[0].error } : { databaseId: row.id, status: "completed" });
    } catch (err) {
      const message = errorText(err);
      console.warn(`Off-server copies for database ${row.id} failed: ${message}`);
      results.push({ databaseId: row.id, status: "failed", error: message });
    }
  }
  return results;
}

/**
 * Remove the database from the server and from Egg. The data volume and the dumps are kept unless
 * `deleteData` is true, and either way `confirmName` must be the database's exact name. Its copies in
 * S3 follow the data: they are deleted only with `deleteData`, because keeping the data, or forgetting a
 * disconnected server, must not destroy what may be the only backup. If the storage cannot be reached,
 * the record still goes and the copies are removed by a later scheduled pass.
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
  if (!forget) assertNotBeingSetUp(row);
  const out = forget
    ? "Removed Egg's record. Nothing on the server was touched."
    : await withDatabaseSession(row, deps, (session, target) =>
      run(session, databaseRemoveScript(target, unitDir(), deleteData, neverRan(row)), "The database could not be removed", 180_000));
  // The script leaves an earlier database's volume and folder alone, and says so.
  const dataDeleted = deleteData && !out.includes(KEPT_EARLIER_DATA);
  // The delete trigger queues every database for removal from S3. Take this one back off, in the same
  // transaction so no scheduled pass can act on it, when the data is being kept.
  await db.transaction(async (tx) => {
    await tx.delete(schema.databases).where(eq(schema.databases.id, row.id));
    if (!deleteData) await tx.delete(schema.databaseOffsitePurges).where(eq(schema.databaseOffsitePurges.databaseId, row.id));
  });
  await audit(userId, "database.delete", row.projectId, { name: row.name, deleteData: dataDeleted });
  const [purge] = await purgeDeletedDatabaseCopies(deps, row.id).catch((err: unknown) => {
    console.warn(`S3 copies of deleted database ${row.id} are still queued: ${errorText(err)}`);
    return [{ databaseId: row.id, status: "pending" as const }];
  });
  const offsiteCopies = !deleteData && row.offsiteBackups ? "kept" : purge?.status ?? "none";
  const offsiteNote = offsiteCopies === "kept" ? " Its copies in S3 were kept."
    : offsiteCopies === "deleted" ? " Its copies in S3 were deleted."
    : offsiteCopies === "pending" ? " Its copies in S3 could not be deleted yet. Egg keeps trying, and the reason is in Egg's log." : "";
  const stack = databaseStack(row.name, serverDiscriminator(row.serverId));
  return { deleted: true, dataDeleted, keptVolume: dataDeleted ? null : databaseVolume(stack), offsiteCopies, message: `${out.trim().split(/\r?\n/).pop() ?? ""}${offsiteNote}` };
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
