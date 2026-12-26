import { and, desc, eq, inArray, isNull, lt, notExists } from "drizzle-orm";
import { audit } from "@/server/audit";
import { assertCleanupAllowsWork } from "@/server/cleanup-guards";
import { isUniqueViolation } from "@/server/db/errors";
import { getDb, schema } from "@/server/db";
import { HttpError } from "@/server/http";
import { orgRoleOf } from "@/server/organizations";
import { assertDeletable, assertOwned, assertPortFree, assertProjectIdle, type ProjectRow } from "@/server/projects";
import { servicePortsForProject } from "@/server/service-config";
import { forgetDeliveriesForDeployments } from "@/server/webhooks";

/** A deleted app stays restorable for this long, then the cleanup job removes it for good. */
export const TRASH_KEEP_MS = 30 * 86_400_000;

type Tx = Parameters<Parameters<Awaited<ReturnType<typeof getDb>>["transaction"]>[0]>[0];
type Row = Record<string, unknown>;

/** SQLite takes 32,766 bound values per statement, and an app's deployment history is never pruned. */
const RESTORE_BATCH = 500;

async function inBatches(rows: Row[], insert: (batch: Record<string, unknown>[]) => Promise<unknown>) {
  for (let i = 0; i < rows.length; i += RESTORE_BATCH) await insert(rows.slice(i, i + RESTORE_BATCH).map(unpack));
}

/** Restore the project and selected child rows with sealed fields and ids intact; omit analytics and log history. */
export type TrashSnapshot = {
  project: Row;
  envVars: Row[];
  deployments: Row[];
  scheduledJobs: Row[];
  /** Alert rules and their last state. Optional so snapshots written before rules existed still restore. */
  alertRules?: Row[];
  /** Domains that pointed at the app. They are kept by the database and re-linked on restore. */
  domainIds: string[];
  /** Databases that were linked to the app, re-linked the same way. */
  databaseIds?: string[];
  members?: Row[];
  sshKeys?: Row[];
  webhooks?: Row[];
  notificationRoutes?: Row[];
  statusPages?: Row[];
  resourceLimits?: Row[];
  analyticsSettings?: Row[];
  statistics?: Row[];
  registryLogins?: Row[];
  securityFindings?: Row[];
  workspaces?: Row[];
  workspaceNotes?: Row[];
  buildCredentials?: Row[];
};

const DATE_KEY = "__date";

/** JSON cannot hold Dates, so each one is written as a tagged millisecond value. */
function pack(row: Record<string, unknown>): Row {
  return Object.fromEntries(
    Object.entries(row).map(([k, v]) => [k, v instanceof Date ? { [DATE_KEY]: v.getTime() } : v])
  );
}

function unpack(row: Row): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).map(([k, v]) => [
      k,
      v !== null && typeof v === "object" && DATE_KEY in v ? new Date((v as Record<string, number>)[DATE_KEY]) : v,
    ])
  );
}

export function encodeSnapshot(snapshot: TrashSnapshot): string {
  return JSON.stringify(snapshot);
}

export function decodeSnapshot(text: string): TrashSnapshot {
  return JSON.parse(text) as TrashSnapshot;
}


/** Snapshot before deleting the live project row, since cascades remove deployments and environment rows. */
export async function moveProjectToTrash(tx: Tx, userId: string, project: ProjectRow, now = new Date()) {
  const deployments = await tx.select().from(schema.deployments).where(eq(schema.deployments.projectId, project.id));
  const envVars = await tx.select().from(schema.envVars).where(eq(schema.envVars.projectId, project.id));
  const scheduledJobs = await tx.select().from(schema.scheduledJobs).where(eq(schema.scheduledJobs.projectId, project.id));
  const rules = await tx.select().from(schema.alertRules).where(eq(schema.alertRules.projectId, project.id));
  const domains = await tx
    .select({ id: schema.domains.id })
    .from(schema.domains)
    .where(eq(schema.domains.projectId, project.id));
  const id = project.id;
  const members = await tx.select().from(schema.projectMembers).where(eq(schema.projectMembers.projectId, id));
  const sshKeys = await tx.select().from(schema.sshKeys).where(eq(schema.sshKeys.projectId, id));
  const webhooks = await tx.select().from(schema.webhooks).where(eq(schema.webhooks.projectId, id));
  const routes = await tx.select().from(schema.projectNotificationRoutes).where(eq(schema.projectNotificationRoutes.projectId, id));
  const statusPages = await tx.select().from(schema.statusPageCollectionMembers).where(eq(schema.statusPageCollectionMembers.projectId, id));
  const limits = await tx.select().from(schema.projectResourceLimits).where(eq(schema.projectResourceLimits.projectId, id));
  const analytics = await tx.select().from(schema.analyticsSettings).where(eq(schema.analyticsSettings.projectId, id));
  const statistics = await tx.select().from(schema.projectStatistics).where(eq(schema.projectStatistics.projectId, id));
  const registryLogins = await tx.select().from(schema.projectRegistryCredentials).where(eq(schema.projectRegistryCredentials.projectId, id));
  const findings = await tx.select().from(schema.configSecurityFindings).where(eq(schema.configSecurityFindings.projectId, id));
  const workspaces = await tx.select().from(schema.graftGreenhouseWorkspaces).where(eq(schema.graftGreenhouseWorkspaces.projectId, id));
  const notes = await tx.select().from(schema.graftGreenhouseNotes).where(inArray(
    schema.graftGreenhouseNotes.workspaceId,
    tx.select({ id: schema.graftGreenhouseWorkspaces.id }).from(schema.graftGreenhouseWorkspaces).where(eq(schema.graftGreenhouseWorkspaces.projectId, id)),
  ));
  // The tokens CI uses to upload builds and read variables; without them restoring breaks the workflow.
  const buildCredentials = await tx.select().from(schema.buildCredentials).where(eq(schema.buildCredentials.projectId, id));
  const databases = await tx.select({ id: schema.databases.id }).from(schema.databases).where(eq(schema.databases.projectId, id));
  const snapshot: TrashSnapshot = {
    project: pack(project),
    envVars: envVars.map(pack),
    deployments: deployments.map(pack),
    scheduledJobs: scheduledJobs.map(pack),
    alertRules: rules.map(pack),
    domainIds: domains.map((d) => d.id),
    databaseIds: databases.map((d) => d.id),
    members: members.map(pack),
    sshKeys: sshKeys.map(pack),
    webhooks: webhooks.map(pack),
    notificationRoutes: routes.map(pack),
    statusPages: statusPages.map(pack),
    resourceLimits: limits.map(pack),
    analyticsSettings: analytics.map(pack),
    statistics: statistics.map(pack),
    registryLogins: registryLogins.map(pack),
    securityFindings: findings.map(pack),
    workspaces: workspaces.map(pack),
    workspaceNotes: notes.map(pack),
    buildCredentials: buildCredentials.map(pack),
  };
  await tx.insert(schema.projectTrash).values({
    projectId: project.id,
    userId,
    name: project.name,
    slug: project.slug,
    serverId: project.serverId,
    payload: encodeSnapshot(snapshot),
    deletedAt: now,
    purgeAt: new Date(now.getTime() + TRASH_KEEP_MS),
  });
  await tx.delete(schema.projects).where(eq(schema.projects.id, project.id));
  // The cascade removes the deployments; their delivery history survives by
  // design, so the links that would now point at nothing are forgotten here.
  await forgetDeliveriesForDeployments(tx, deployments.map((d) => d.id));
}

/** Delete an app by moving it to the trash. Refused while protected or while work is running. */
export async function trashProject(userId: string, projectId: string, now = new Date()) {
  const project = await assertOwned(userId, projectId);
  const db = await getDb();
  await db.transaction(async (tx) => {
    const current = await tx.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get();
    if (!current) throw new HttpError(404, "Project not found", "not_found");
    assertDeletable(current);
    await assertCleanupAllowsWork(tx, userId, projectId);
    await assertProjectIdle(tx, projectId);
    await moveProjectToTrash(tx, userId, current, now);
  });
  await audit(userId, "project.delete", null, { name: project.name });
}

export type TrashedProjectView = {
  projectId: string;
  name: string;
  slug: string;
  serverId: string;
  deletedAt: Date;
  purgeAt: Date;
};

/** The owner's trashed apps, most recently deleted first. */
export async function listTrashedProjects(userId: string): Promise<TrashedProjectView[]> {
  const db = await getDb();
  return db
    .select({
      projectId: schema.projectTrash.projectId,
      name: schema.projectTrash.name,
      slug: schema.projectTrash.slug,
      serverId: schema.projectTrash.serverId,
      deletedAt: schema.projectTrash.deletedAt,
      purgeAt: schema.projectTrash.purgeAt,
    })
    .from(schema.projectTrash)
    .where(eq(schema.projectTrash.userId, userId))
    .orderBy(desc(schema.projectTrash.deletedAt));
}


/** The app must still fit where it was: its server, no cleanup running, and every port free. */
async function assertPlacement(tx: Tx, userId: string, project: ProjectRow) {
  // Not necessarily the owner's: an app transferred before transfers were refused sits on the old owner's server.
  const server = await tx.select({ id: schema.servers.id }).from(schema.servers)
    .where(eq(schema.servers.id, project.serverId)).get();
  if (!server) throw new HttpError(409, "The server this app ran on has been removed, so the app cannot be restored.", "conflict");
  await assertCleanupAllowsWork(tx, userId, project.id);
  const wanted = servicePortsForProject(project).map((p) => p.servicePort);
  if (wanted.length === 0) return;
  const taken = "Another app on this server now uses one of this app's ports. Change that port, then restore.";
  for (const port of wanted) await assertPortFree(tx, project.serverId, port, taken);
  const others = await tx.select().from(schema.projects).where(eq(schema.projects.serverId, project.serverId));
  if (others.some((other) => servicePortsForProject(other).some((p) => wanted.includes(p.servicePort)))) {
    throw new HttpError(409, taken, "conflict");
  }
}

/**
 * Roles that are still meant to apply. In an organization that is people who have stayed in it since
 * the delete; someone removed meanwhile would have lost the role had the app been live.
 */
async function restorableMembers(tx: Tx, rows: Row[], orgId: string | null, deletedAt: Date): Promise<Row[]> {
  if (rows.length === 0) return [];
  const present = orgId
    ? (await tx.select({ id: schema.orgMembers.userId, since: schema.orgMembers.createdAt }).from(schema.orgMembers)
      .where(eq(schema.orgMembers.orgId, orgId))).filter((m) => m.since <= deletedAt)
    : await tx.select({ id: schema.users.id }).from(schema.users)
      .where(inArray(schema.users.id, rows.map((row) => row.userId as string)));
  const ids = new Set(present.map((p) => p.id));
  return rows.filter((row) => ids.has(row.userId as string));
}

/** Put back the rows that hang off the app, dropping any whose other end has gone since. */
async function restoreSettings(tx: Tx, userId: string, snapshot: TrashSnapshot) {
  const destinations = new Set((await tx.select({ id: schema.notificationDestinations.id }).from(schema.notificationDestinations)
    .where(eq(schema.notificationDestinations.userId, userId))).map((d) => d.id));
  const pages = new Set((await tx.select({ id: schema.statusPageCollections.id }).from(schema.statusPageCollections)
    .where(eq(schema.statusPageCollections.userId, userId))).map((p) => p.id));
  const authors = [...(snapshot.workspaces ?? []).map((row) => row.userId), ...(snapshot.workspaceNotes ?? []).map((row) => row.authorId)] as string[];
  const users = new Set((await tx.select({ id: schema.users.id }).from(schema.users)
    .where(inArray(schema.users.id, [...new Set(authors)]))).map((u) => u.id));
  const owned = (rows: Row[] = []) => rows.filter((row) => row.userId === userId);
  const workspaces = (snapshot.workspaces ?? []).filter((row) => users.has(row.userId as string));
  const workspaceIds = new Set(workspaces.map((row) => row.id));
  const notes = (snapshot.workspaceNotes ?? []).filter((row) => workspaceIds.has(row.workspaceId) && users.has(row.authorId as string));

  await inBatches(owned(snapshot.sshKeys), (b) => tx.insert(schema.sshKeys).values(b as (typeof schema.sshKeys.$inferInsert)[]));
  await inBatches(owned(snapshot.webhooks), (b) => tx.insert(schema.webhooks).values(b as (typeof schema.webhooks.$inferInsert)[]));
  await inBatches((snapshot.notificationRoutes ?? []).filter((row) => destinations.has(row.destinationId as string)),
    (b) => tx.insert(schema.projectNotificationRoutes).values(b as (typeof schema.projectNotificationRoutes.$inferInsert)[]));
  await inBatches((snapshot.statusPages ?? []).filter((row) => pages.has(row.collectionId as string)),
    (b) => tx.insert(schema.statusPageCollectionMembers).values(b as (typeof schema.statusPageCollectionMembers.$inferInsert)[]));
  await inBatches(snapshot.resourceLimits ?? [], (b) => tx.insert(schema.projectResourceLimits).values(b as (typeof schema.projectResourceLimits.$inferInsert)[]));
  await inBatches(snapshot.analyticsSettings ?? [], (b) => tx.insert(schema.analyticsSettings).values(b as (typeof schema.analyticsSettings.$inferInsert)[]));
  await inBatches(snapshot.statistics ?? [], (b) => tx.insert(schema.projectStatistics).values(b as (typeof schema.projectStatistics.$inferInsert)[]));
  await inBatches(snapshot.registryLogins ?? [], (b) => tx.insert(schema.projectRegistryCredentials).values(b as (typeof schema.projectRegistryCredentials.$inferInsert)[]));
  await inBatches(snapshot.securityFindings ?? [], (b) => tx.insert(schema.configSecurityFindings).values(b as (typeof schema.configSecurityFindings.$inferInsert)[]));
  await inBatches(workspaces, (b) => tx.insert(schema.graftGreenhouseWorkspaces).values(b as (typeof schema.graftGreenhouseWorkspaces.$inferInsert)[]));
  await inBatches(notes, (b) => tx.insert(schema.graftGreenhouseNotes).values(b as (typeof schema.graftGreenhouseNotes.$inferInsert)[]));
  await inBatches(snapshot.buildCredentials ?? [], (b) => tx.insert(schema.buildCredentials).values(b as (typeof schema.buildCredentials.$inferInsert)[]));
}

/** A saved login or connection removed while the app was in the trash is left unset. */
async function withExistingLogins(tx: Tx, project: ProjectRow): Promise<ProjectRow> {
  const connection = project.providerConnectionId && await tx.select({ id: schema.providerConnections.id }).from(schema.providerConnections)
    .where(eq(schema.providerConnections.id, project.providerConnectionId)).get();
  const registry = project.registryCredentialId && await tx.select({ id: schema.registryCredentials.id }).from(schema.registryCredentials)
    .where(eq(schema.registryCredentials.id, project.registryCredentialId)).get();
  return {
    ...project,
    providerConnectionId: connection ? project.providerConnectionId : null,
    registryCredentialId: registry ? project.registryCredentialId : null,
  };
}

/**
 * Restore records only if names, ports, webhooks, and domains remain free; remote services must be
 * redeployed. An app whose owner has left its organization comes back as a personal app.
 */
export async function restoreTrashedProject(userId: string, projectId: string): Promise<ProjectRow> {
  const db = await getDb();
  let project: ProjectRow;
  try {
    project = await db.transaction(async (tx) => {
      const trashed = await tx
        .select()
        .from(schema.projectTrash)
        .where(and(eq(schema.projectTrash.projectId, projectId), eq(schema.projectTrash.userId, userId)))
        .get();
      if (!trashed) throw new HttpError(404, "Trashed project not found", "not_found");
      const snapshot = decodeSnapshot(trashed.payload);
      const saved = unpack(snapshot.project) as ProjectRow;
      await assertPlacement(tx, userId, saved);

      const orgId = saved.orgId && (await orgRoleOf(userId, saved.orgId, tx)) !== null ? saved.orgId : null;
      const leftOrganization = Boolean(saved.orgId) && orgId === null;
      const restored = { ...(await withExistingLogins(tx, saved)), orgId };
      await tx.insert(schema.projects).values(restored as typeof schema.projects.$inferInsert);
      await inBatches(snapshot.deployments, (batch) => tx.insert(schema.deployments).values(batch as (typeof schema.deployments.$inferInsert)[]));
      await inBatches(snapshot.envVars, (batch) => tx.insert(schema.envVars).values(batch as (typeof schema.envVars.$inferInsert)[]));
      await inBatches(snapshot.scheduledJobs, (batch) => tx.insert(schema.scheduledJobs).values(batch as (typeof schema.scheduledJobs.$inferInsert)[]));
      if (snapshot.domainIds.length) {
        await tx
          .update(schema.domains)
          .set({ projectId: restored.id })
          .where(and(inArray(schema.domains.id, snapshot.domainIds), isNull(schema.domains.projectId)));
      }
      if (snapshot.databaseIds?.length) {
        await tx.update(schema.databases).set({ projectId: restored.id }).where(and(
          inArray(schema.databases.id, snapshot.databaseIds), isNull(schema.databases.projectId),
          eq(schema.databases.userId, userId), eq(schema.databases.serverId, restored.serverId),
        ));
      }
      await inBatches(snapshot.alertRules ?? [], (batch) => tx.insert(schema.alertRules).values(batch as (typeof schema.alertRules.$inferInsert)[]));
      // Roles granted inside an organization do not follow the app out of it.
      const members = leftOrganization ? [] : await restorableMembers(tx, (snapshot.members ?? []).map(unpack), orgId, trashed.deletedAt);
      if (members.length) await tx.insert(schema.projectMembers).values(members as (typeof schema.projectMembers.$inferInsert)[]);
      await restoreSettings(tx, userId, snapshot);
      await tx.delete(schema.projectTrash).where(eq(schema.projectTrash.projectId, projectId));
      return restored;
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new HttpError(
        409,
        "Another app on this server now uses this name, port, webhook or domain. Rename or change it, then restore.",
        "conflict"
      );
    }
    throw err;
  }
  await audit(userId, "project.restore", project.id, { name: project.name });
  return project;
}

/**
 * The cleanup job's hard delete: trash rows past their 30 days are removed for
 * good. Nothing else removes a project's stored records. Returns how many were purged.
 */
export async function purgeExpiredTrash(now = new Date(), limit = 100): Promise<number> {
  const db = await getDb();
  const due = await db
    .select({ projectId: schema.projectTrash.projectId, userId: schema.projectTrash.userId, name: schema.projectTrash.name, serverId: schema.projectTrash.serverId })
    .from(schema.projectTrash)
    .where(lt(schema.projectTrash.purgeAt, now))
    .limit(limit);
  for (const row of due) {
    await db.delete(schema.projectTrash).where(eq(schema.projectTrash.projectId, row.projectId));
    await audit(row.userId, "project.purge", null, { name: row.name });
    // A disconnected server kept only so this app could be restored goes with it, which frees its Nest login.
    await db.delete(schema.servers).where(and(
      eq(schema.servers.id, row.serverId), eq(schema.servers.status, "disconnected"),
      notExists(db.select().from(schema.projects).where(eq(schema.projects.serverId, row.serverId))),
      notExists(db.select().from(schema.databases).where(eq(schema.databases.serverId, row.serverId))),
      notExists(db.select().from(schema.projectTrash).where(eq(schema.projectTrash.serverId, row.serverId))),
    ));
  }
  return due.length;
}
