import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { tagAudit } from "@/server/api-v1-audit";
import { endpoint, NOT_FOUND_NOTE, type Endpoint } from "@/server/api-v1-kit";
import {
  backupDatabase,
  copyDatabaseOffsite,
  createDatabase,
  createDatabaseInput,
  deleteDatabase,
  getDatabase,
  listDatabaseBackups,
  listDatabases,
  listOffsiteCopies,
  restoreDatabase,
  startDatabase,
  stopDatabase,
  updateDatabase,
  type DatabaseView,
} from "@/server/databases";
import { DATABASE_STATES } from "@/server/db/schema";
import { notFound } from "@/server/http";

/**
 * One-click databases in the public API and MCP. The password is sealed at rest and is never
 * returned by any endpoint: the linked app receives it inside its connection variable at deploy time.
 */

const databaseId = z.string().trim().min(1).max(64).describe("The database id, from list_databases.");
const HONEST =
  "Each database is one Postgres or Redis container on one of your servers, with a data volume and daily dumps on the same server. There are no replicas, no failover and no point-in-time recovery: a dump is the only way back, so turn on off-server copies (offsiteBackups) for real disaster recovery.";

const databaseSchema = z.object({
  id: z.string(),
  name: z.string(),
  engine: z.enum(["postgres", "redis"]),
  version: z.string(),
  image: z.string(),
  serverId: z.string(),
  serverAddress: z.string(),
  projectId: z.string().nullable().describe("The app that receives the connection variable at its next production deploy."),
  projectName: z.string().nullable(),
  projectSlug: z.string().nullable(),
  envName: z.string().describe("The variable the linked app receives, such as DATABASE_URL."),
  hostPort: z.number().int().describe("The port on 127.0.0.1 of the server. Never published publicly."),
  state: z.enum(DATABASE_STATES),
  lastError: z.string().nullable(),
  stoppedAt: z.string().nullable(),
  backupHour: z.number().int().nullable().describe("Hour (UTC) of the daily dump, or null when scheduled dumps are off."),
  backupKeep: z.number().int().describe("How many dumps are kept on the server."),
  offsiteBackups: z.boolean().describe("True when each verified dump is also copied to the S3 storage the server is set up with."),
  container: z.string(),
  volume: z.string(),
  folder: z.string(),
  shellCommand: z.string().describe("A command for the server's terminal that opens a database shell."),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const offsiteResultSchema = z.object({
  copied: z.array(z.string()).describe("The dumps copied to S3 by this call."),
  failed: z.array(z.object({ file: z.string(), error: z.string() })).describe("Dumps that could not be copied. Each stays on the server."),
});

const backupsSchema = z.object({
  containerState: z.string().describe("Docker's state of the container, or missing."),
  last: z.object({ at: z.string(), result: z.enum(["ok", "failed", "skipped"]), message: z.string() }).nullable(),
  backups: z.array(z.object({ file: z.string(), sizeBytes: z.number().int(), createdAt: z.string() })),
});

/** A project-scoped token only sees, and acts on, the databases of its own projects. */
async function visibleDatabase(p: Principal, id: string): Promise<DatabaseView> {
  const view = await getDatabase(p.userId, id);
  const allowed = p.projectIds ?? [];
  if (allowed.length > 0 && (!view.projectId || !allowed.includes(view.projectId))) throw notFound("Database not found");
  return view;
}

const create = createDatabaseInput.shape;

export const DATABASE_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "list_databases",
    method: "GET",
    path: "/databases",
    scope: "projects:read",
    bucket: "read",
    tag: "Resources",
    summary: "List databases",
    description: `List your one-click Postgres and Redis databases, with the app each one is linked to and the variable it receives. Passwords are never returned. ${HONEST}`,
    query: { projectId: z.string().trim().min(1).max(64).optional().describe("Only the databases linked to this app.") },
    response: z.object({ databases: z.array(databaseSchema) }),
    errors: [400],
    run: async (p, i) => {
      requireScope(p, "projects:read");
      return { databases: await listDatabases(p.userId, { projectId: i.projectId, projectIds: p.projectIds }) };
    },
  }),
  endpoint({
    id: "get_database",
    method: "GET",
    path: "/databases/{databaseId}",
    scope: "projects:read",
    bucket: "read",
    tag: "Resources",
    summary: "Get a database",
    description: `Read one database: engine, version, state, linked app, variable name, backup schedule and where its container, volume and folder are on the server. ${NOT_FOUND_NOTE}`,
    pathParams: { databaseId },
    response: z.object({ database: databaseSchema }),
    errors: [404],
    run: async (p, i) => {
      requireScope(p, "projects:read");
      return { database: await visibleDatabase(p, i.databaseId) };
    },
  }),
  endpoint({
    id: "create_database",
    method: "POST",
    path: "/databases",
    scope: "projects:write",
    bucket: "ssh",
    status: 201,
    tag: "Resources",
    summary: "Create a database",
    description: `Create and start a Postgres or Redis database on one of your servers, and optionally link it to an app on the same server. Only servers whose Docker Compose capability check passes can run one; otherwise this returns 400 with the reason. Egg generates the password and seals it; the linked app receives it inside its connection variable (DATABASE_URL or REDIS_URL by default) at its next production deploy, so deploy the app afterwards. The database listens on the app's Docker network and on 127.0.0.1 of the server, never publicly. Daily dumps are on at 03:00 UTC unless backupHour is null. Pulling the image can take a minute. ${HONEST}`,
    body: {
      serverId: create.serverId.describe("The server, from list_servers."),
      engine: create.engine.describe("postgres or redis."),
      name: create.name.describe("Lowercase letters, digits and hyphens, up to 30. Defaults to the app's name with -db or -redis."),
      version: create.version.describe("Major version: 17 or 16 for postgres, 7.4 for redis. Defaults to the newest."),
      projectId: create.projectId.describe("The app on the same server that receives the connection variable."),
      envName: create.envName.describe("The variable name. Defaults to DATABASE_URL (postgres) or REDIS_URL (redis)."),
      hostPort: create.hostPort.describe("The port on 127.0.0.1 of the server. Egg picks a free one when omitted."),
      backupHour: create.backupHour.describe("Hour (UTC, 0 to 23) of the daily dump, or null for no scheduled dumps. Defaults to 3."),
      backupKeep: create.backupKeep.describe("How many dumps to keep on the server, 1 to 30. Defaults to 7."),
      offsiteBackups: create.offsiteBackups.describe("Also copy each verified dump to S3. Needs the storage to be set up. Defaults to false."),
    },
    response: z.object({ database: databaseSchema }),
    errors: [400, 404, 409, 502],
    run: async (p, i) => {
      requireScope(p, "projects:write");
      return { database: await tagAudit(p, "database.create", () => createDatabase(p.userId, i)) };
    },
  }),
  endpoint({
    id: "update_database",
    method: "PATCH",
    path: "/databases/{databaseId}",
    scope: "projects:write",
    bucket: "ssh",
    tag: "Resources",
    summary: "Link a database or change its backups",
    description: `Link the database to an app on its server (or unlink it with projectId null), rename the variable the app receives, or change the daily dump hour and how many dumps are kept. A new link or name applies at the app's next production deploy; this call never deploys or starts the app. ${NOT_FOUND_NOTE}`,
    pathParams: { databaseId },
    body: {
      projectId: z.string().trim().min(1).max(64).nullable().optional().describe("The app to link, or null to unlink."),
      envName: create.envName.describe("The variable name the app receives."),
      backupHour: create.backupHour.describe("Hour (UTC) of the daily dump, or null to turn scheduled dumps off."),
      backupKeep: create.backupKeep.describe("How many dumps to keep, 1 to 30."),
      offsiteBackups: create.offsiteBackups.describe("Turn copying each verified dump to S3 on or off. Turning it on needs the storage to be set up."),
    },
    response: z.object({ database: databaseSchema }),
    errors: [400, 404, 409, 502],
    run: async (p, { databaseId: id, ...changes }) => {
      requireScope(p, "projects:write");
      await visibleDatabase(p, id);
      return { database: await tagAudit(p, "database.update", () => updateDatabase(p.userId, id, changes)) };
    },
  }),
  endpoint({
    id: "start_database",
    method: "POST",
    path: "/databases/{databaseId}/start",
    scope: "projects:write",
    bucket: "ssh",
    tag: "Resources",
    summary: "Start a database",
    description: `Start a stopped database, or retry one that failed to start. A stopped database only runs again through this call. ${NOT_FOUND_NOTE}`,
    pathParams: { databaseId },
    response: z.object({ database: databaseSchema }),
    errors: [404, 502],
    run: async (p, i) => {
      requireScope(p, "projects:write");
      await visibleDatabase(p, i.databaseId);
      return { database: await tagAudit(p, "database.start", () => startDatabase(p.userId, i.databaseId)) };
    },
  }),
  endpoint({
    id: "stop_database",
    method: "POST",
    path: "/databases/{databaseId}/stop",
    scope: "projects:write",
    bucket: "ssh",
    tag: "Resources",
    summary: "Stop a database",
    description: `Stop the database container. Its data stays; the linked app cannot connect until it is started again, and it stays stopped across server restarts. Scheduled dumps are skipped while it is stopped. ${NOT_FOUND_NOTE}`,
    pathParams: { databaseId },
    response: z.object({ database: databaseSchema }),
    errors: [404, 502],
    run: async (p, i) => {
      requireScope(p, "projects:write");
      await visibleDatabase(p, i.databaseId);
      return { database: await tagAudit(p, "database.stop", () => stopDatabase(p.userId, i.databaseId)) };
    },
  }),
  endpoint({
    id: "list_database_backups",
    method: "GET",
    path: "/databases/{databaseId}/backups",
    scope: "projects:read",
    bucket: "ssh",
    tag: "Resources",
    summary: "List a database's dumps",
    description: `List the dumps kept on the server, newest first, with the result of the last dump attempt. Each dump was read back after it was written, which proves it restores. Opens an SSH session. ${NOT_FOUND_NOTE}`,
    pathParams: { databaseId },
    response: backupsSchema,
    errors: [404, 502],
    run: async (p, i) => {
      requireScope(p, "projects:read");
      await visibleDatabase(p, i.databaseId);
      return listDatabaseBackups(p.userId, i.databaseId);
    },
  }),
  endpoint({
    id: "list_database_offsite_copies",
    method: "GET",
    path: "/databases/{databaseId}/offsite-copies",
    scope: "projects:read",
    bucket: "read",
    tag: "Resources",
    summary: "List a database's S3 copies",
    description: `List the dumps of this database that are copied to S3, newest first, and whether off-server copies are on. Only this database's own folder in the storage is read. When the server has no S3 storage set up, configured is false and problem says why. ${NOT_FOUND_NOTE}`,
    pathParams: { databaseId },
    response: z.object({
      enabled: z.boolean(),
      configured: z.boolean(),
      problem: z.string().nullable(),
      copies: z.array(z.object({ file: z.string(), sizeBytes: z.number().int(), createdAt: z.string() })),
    }),
    errors: [404],
    run: async (p, i) => {
      requireScope(p, "projects:read");
      await visibleDatabase(p, i.databaseId);
      return listOffsiteCopies(p.userId, i.databaseId);
    },
  }),
  endpoint({
    id: "copy_database_offsite",
    method: "POST",
    path: "/databases/{databaseId}/offsite-copies",
    scope: "projects:write",
    bucket: "ssh",
    tag: "Resources",
    summary: "Copy the dumps to S3 now",
    description: `Copy every dump on the server that is not in S3 yet to the S3 storage, and return what was copied and what failed. A failed copy keeps its dump on the server, so the next call or the hourly sweep tries again. Needs off-server copies on for this database. Opens an SSH session. ${NOT_FOUND_NOTE}`,
    pathParams: { databaseId },
    response: offsiteResultSchema,
    errors: [400, 404, 409, 502],
    run: async (p, i) => {
      requireScope(p, "projects:write");
      await visibleDatabase(p, i.databaseId);
      return tagAudit(p, "database.offsite_copy", () => copyDatabaseOffsite(p.userId, i.databaseId));
    },
  }),
  endpoint({
    id: "backup_database",
    method: "POST",
    path: "/databases/{databaseId}/backups",
    scope: "projects:write",
    bucket: "ssh",
    status: 201,
    tag: "Resources",
    summary: "Dump a database now",
    description: `Dump the database now with the same script the daily timer runs, and return the new dump's file name. The oldest dumps beyond the kept count are removed. With off-server copies on, the new dump is also copied to S3, and a failed copy is reported in offsite while the dump stays on the server. Fails with 409 while the database is stopped. ${NOT_FOUND_NOTE}`,
    pathParams: { databaseId },
    response: z.object({ file: z.string(), offsite: offsiteResultSchema.nullable().describe("The S3 copy of the new dump, or null when off-server copies are off.") }),
    errors: [404, 409, 502],
    run: async (p, i) => {
      requireScope(p, "projects:write");
      await visibleDatabase(p, i.databaseId);
      return tagAudit(p, "database.backup", () => backupDatabase(p.userId, i.databaseId));
    },
  }),
  endpoint({
    id: "restore_database",
    method: "POST",
    path: "/databases/{databaseId}/restore",
    scope: "projects:write",
    bucket: "ssh",
    tag: "Resources",
    summary: "Restore a database from a dump",
    description: `DESTRUCTIVE: replaces the database's data with one dump from list_database_backups, or with one of its off-server copies from list_database_offsite_copies when source is offsite (the copy is downloaded and put back on the server first). confirmName must exactly match the database name. The current data is dumped first (its file is returned as safetyDump), so the restore can be undone. Postgres restores in one transaction (all or nothing); tables created after the dump was made are kept. Redis restarts with the dump. Refused while the database is stopped. Only use when the user asked. ${NOT_FOUND_NOTE}`,
    pathParams: { databaseId },
    body: {
      file: z.string().trim().min(1).max(64).describe("The dump's file name, from list_database_backups or list_database_offsite_copies."),
      confirmName: z.string().min(1).max(64).describe("The exact database name to confirm."),
      source: z.enum(["server", "offsite"]).optional().describe("server (default) restores a dump kept on the server; offsite restores its copy in S3."),
    },
    response: z.object({ restored: z.string(), safetyDump: z.string().nullable(), source: z.enum(["server", "offsite"]) }),
    errors: [400, 404, 409, 502],
    destructive: true,
    run: async (p, { databaseId: id, ...input }) => {
      requireScope(p, "projects:write");
      await visibleDatabase(p, id);
      return tagAudit(p, "database.restore", () => restoreDatabase(p.userId, id, input));
    },
  }),
  endpoint({
    id: "delete_database",
    method: "DELETE",
    path: "/databases/{databaseId}",
    scope: "projects:write",
    bucket: "ssh",
    tag: "Resources",
    summary: "Delete a database",
    description: `DESTRUCTIVE. Removes the database container, its backup timer and its record in Egg. The data volume and the dumps are KEPT on the server unless deleteData is true, which deletes them for good. Its copies in S3 storage follow the data: kept unless deleteData is true. confirmName must exactly match the database name either way. Unlink or redeploy the app afterwards, or it keeps a variable that points nowhere. Only use when the user asked, and only pass deleteData when the user explicitly asked to delete the data. ${NOT_FOUND_NOTE}`,
    pathParams: { databaseId },
    body: {
      confirmName: z.string().min(1).max(64).describe("The exact database name to confirm."),
      deleteData: z.boolean().optional().describe("Also delete the data volume and every dump. Cannot be undone. Default false."),
    },
    response: z.object({ deleted: z.boolean(), dataDeleted: z.boolean(), keptVolume: z.string().nullable(), offsiteCopies: z.enum(["kept", "deleted", "pending", "none"]).describe("The S3 copies: kept with the data, deleted now, still to be deleted, or none found."), message: z.string() }),
    errors: [400, 404, 502],
    destructive: true,
    run: async (p, { databaseId: id, ...input }) => {
      requireScope(p, "projects:write");
      await visibleDatabase(p, id);
      return tagAudit(p, "database.delete", () => deleteDatabase(p.userId, id, input));
    },
  }),
];
