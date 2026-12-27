import { and, asc, desc, eq, inArray, max } from "drizzle-orm";
import { z } from "zod";
import { timeAgo } from "@/lib/status";
import { config } from "@/server/config";
import { newId, randomToken } from "@/server/crypto";
import { shownMonitorState } from "@/server/deploy/app-state";
import { getDb, schema, withLockRetry, type Db } from "@/server/db";
import { notFound, zodToHttp } from "@/server/http";

/**
 * Owner-managed groups of projects that can be shown together on one public
 * status page. Public reads deliberately select only the fields listed in
 * `PublicStatusCollection` below.
 */

const MAX_COLLECTION_MEMBERS = 100;

export const statusCollectionNameInput = z.string().trim().min(1).max(80);

export const statusCollectionProjectIdsInput = z
  .array(z.string().trim().min(1).max(100))
  .max(MAX_COLLECTION_MEMBERS)
  .superRefine((projectIds, ctx) => {
    if (new Set(projectIds).size !== projectIds.length) {
      ctx.addIssue({ code: "custom", message: "A project can only appear once in a collection." });
    }
  });

export const createStatusCollectionInput = z.strictObject({
  name: statusCollectionNameInput,
  projectIds: statusCollectionProjectIdsInput.optional(),
});

export const updateStatusCollectionInput = z
  .strictObject({
    name: statusCollectionNameInput.optional(),
    projectIds: statusCollectionProjectIdsInput.optional(),
    published: z.boolean().optional(),
  })
  .refine((value) => value.name !== undefined || value.projectIds !== undefined || value.published !== undefined, {
    message: "Provide a name, projectIds, or published value to update.",
  });

export type StatusCollectionView = {
  id: string;
  name: string;
  published: boolean;
  url: string | null;
  projectIds: string[];
  createdAt: string;
  updatedAt: string;
};

export type PublicStatusCollection = {
  name: string;
  updatedAt: string;
  members: {
    slug: string;
    name: string;
    monitorState: "unknown" | "up" | "down";
    monitorSince: string | null;
    lastDeployAge: string | null;
  }[];
};

type CollectionRow = typeof schema.statusPageCollections.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

function parseInput<T>(inputSchema: z.ZodType<T>, raw: unknown): T {
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) throw zodToHttp(parsed.error);
  return parsed.data;
}

function statusCollectionUrl(key: string) {
  return `${config().APP_URL.replace(/\/$/, "")}/status/collections/${key}`;
}

function collectionView(row: CollectionRow, projectIds: string[]): StatusCollectionView {
  return {
    id: row.id,
    name: row.name,
    published: row.statusKey !== null,
    url: row.statusKey ? statusCollectionUrl(row.statusKey) : null,
    projectIds,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function ownedCollection(db: Db | Tx, userId: string, collectionId: string) {
  const collection = await db
    .select()
    .from(schema.statusPageCollections)
    .where(and(eq(schema.statusPageCollections.id, collectionId), eq(schema.statusPageCollections.userId, userId)))
    .get();
  if (!collection) throw notFound("Status collection not found");
  return collection;
}

async function assertOwnedProjects(db: Db | Tx, userId: string, projectIds: string[]) {
  if (projectIds.length === 0) return;
  const owned = await db
    .select({ id: schema.projects.id })
    .from(schema.projects)
    .where(and(eq(schema.projects.userId, userId), inArray(schema.projects.id, projectIds)));
  if (owned.length !== projectIds.length) throw notFound("Project not found");
}

/** A member row outlives an ownership transfer, and a page may only show its own owner's apps. */
const stillOwned = eq(schema.projects.userId, schema.statusPageCollections.userId);

async function projectIdsFor(db: Db | Tx, collectionId: string): Promise<string[]> {
  const rows = await db
    .select({ projectId: schema.statusPageCollectionMembers.projectId })
    .from(schema.statusPageCollectionMembers)
    .innerJoin(schema.projects, eq(schema.statusPageCollectionMembers.projectId, schema.projects.id))
    .innerJoin(schema.statusPageCollections, eq(schema.statusPageCollectionMembers.collectionId, schema.statusPageCollections.id))
    .where(and(eq(schema.statusPageCollectionMembers.collectionId, collectionId), stillOwned))
    .orderBy(asc(schema.statusPageCollectionMembers.position), asc(schema.statusPageCollectionMembers.projectId));
  return rows.map((row) => row.projectId);
}

/** Create a named collection, validating all initial members before writing. */
export async function createStatusCollection(userId: string, raw: unknown): Promise<StatusCollectionView> {
  const input = parseInput(createStatusCollectionInput, raw);
  const db = await getDb();
  const now = new Date();
  const id = newId();
  const projectIds = input.projectIds ?? [];

  await withLockRetry(() =>
    db.transaction(async (tx) => {
      await assertOwnedProjects(tx, userId, projectIds);
      await tx.insert(schema.statusPageCollections).values({
        id,
        userId,
        statusKey: null,
        name: input.name,
        createdAt: now,
        updatedAt: now,
      });
      if (projectIds.length > 0) {
        await tx.insert(schema.statusPageCollectionMembers).values(
          projectIds.map((projectId, position) => ({ collectionId: id, projectId, position }))
        );
      }
    })
  );

  return getStatusCollection(userId, id);
}

/** List only this owner's collections, newest first, with members in display order. */
export async function listStatusCollections(userId: string): Promise<StatusCollectionView[]> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(schema.statusPageCollections)
    .where(eq(schema.statusPageCollections.userId, userId))
    .orderBy(desc(schema.statusPageCollections.createdAt), desc(schema.statusPageCollections.id));
  if (rows.length === 0) return [];

  const members = await db
    .select({ collectionId: schema.statusPageCollectionMembers.collectionId, projectId: schema.statusPageCollectionMembers.projectId })
    .from(schema.statusPageCollectionMembers)
    .innerJoin(schema.projects, eq(schema.statusPageCollectionMembers.projectId, schema.projects.id))
    .innerJoin(schema.statusPageCollections, eq(schema.statusPageCollectionMembers.collectionId, schema.statusPageCollections.id))
    .where(and(inArray(schema.statusPageCollectionMembers.collectionId, rows.map((row) => row.id)), stillOwned))
    .orderBy(asc(schema.statusPageCollectionMembers.position), asc(schema.statusPageCollectionMembers.projectId));
  const byCollection = new Map<string, string[]>();
  for (const member of members) {
    const ids = byCollection.get(member.collectionId) ?? [];
    ids.push(member.projectId);
    byCollection.set(member.collectionId, ids);
  }
  return rows.map((row) => collectionView(row, byCollection.get(row.id) ?? []));
}

/** Read one collection as its owner. Someone else's id is indistinguishable from a missing id. */
export async function getStatusCollection(userId: string, collectionId: string): Promise<StatusCollectionView> {
  const db = await getDb();
  const collection = await ownedCollection(db, userId, collectionId);
  return collectionView(collection, await projectIdsFor(db, collection.id));
}

/** Replace the ordered member list. Positions are always the supplied array indexes. */
export async function setMembers(userId: string, collectionId: string, projectIds: string[]): Promise<StatusCollectionView> {
  return updateStatusCollection(userId, collectionId, { projectIds });
}

/** Update the name, ordered membership, and/or publication state atomically. */
export async function updateStatusCollection(
  userId: string,
  collectionId: string,
  raw: unknown
): Promise<StatusCollectionView> {
  const input = parseInput(updateStatusCollectionInput, raw);
  const db = await getDb();
  const now = new Date();

  await withLockRetry(() =>
    db.transaction(async (tx) => {
      const current = await ownedCollection(tx, userId, collectionId);
      if (input.projectIds !== undefined) await assertOwnedProjects(tx, userId, input.projectIds);

      const changes: Partial<typeof schema.statusPageCollections.$inferInsert> = { updatedAt: now };
      if (input.name !== undefined) changes.name = input.name;
      if (input.published === true && current.statusKey === null) changes.statusKey = randomToken(9);
      if (input.published === false) changes.statusKey = null;

      await tx
        .update(schema.statusPageCollections)
        .set(changes)
        .where(and(eq(schema.statusPageCollections.id, collectionId), eq(schema.statusPageCollections.userId, userId)));

      if (input.projectIds !== undefined) {
        await tx
          .delete(schema.statusPageCollectionMembers)
          .where(eq(schema.statusPageCollectionMembers.collectionId, collectionId));
        if (input.projectIds.length > 0) {
          await tx.insert(schema.statusPageCollectionMembers).values(
            input.projectIds.map((projectId, position) => ({ collectionId, projectId, position }))
          );
        }
      }
    })
  );

  return getStatusCollection(userId, collectionId);
}

export async function publishStatusCollection(userId: string, collectionId: string): Promise<StatusCollectionView> {
  return updateStatusCollection(userId, collectionId, { published: true });
}

export async function unpublishStatusCollection(userId: string, collectionId: string): Promise<StatusCollectionView> {
  return updateStatusCollection(userId, collectionId, { published: false });
}

/** Delete an owner's collection. The database cascades its member rows. */
export async function deleteStatusCollection(userId: string, collectionId: string): Promise<void> {
  const db = await getDb();
  const deleted = await db
    .delete(schema.statusPageCollections)
    .where(and(eq(schema.statusPageCollections.id, collectionId), eq(schema.statusPageCollections.userId, userId)))
    .returning({ id: schema.statusPageCollections.id });
  if (deleted.length === 0) throw notFound("Status collection not found");
}

/** Public collection data never contains its owner id, project ids, or deploy details. */
export async function getPublicCollection(statusKey: string, now = new Date()): Promise<PublicStatusCollection | null> {
  if (!/^[A-Za-z0-9_-]{8,40}$/.test(statusKey)) return null;
  const db = await getDb();
  const collection = await db
    .select({ id: schema.statusPageCollections.id, name: schema.statusPageCollections.name, updatedAt: schema.statusPageCollections.updatedAt })
    .from(schema.statusPageCollections)
    .where(eq(schema.statusPageCollections.statusKey, statusKey))
    .get();
  if (!collection) return null;

  const members = await db
    .select({
      id: schema.projects.id,
      slug: schema.projects.slug,
      name: schema.projects.name,
      monitorState: schema.projects.monitorState,
      monitorSince: schema.projects.monitorSince,
      stoppedAt: schema.projects.stoppedAt,
    })
    .from(schema.statusPageCollectionMembers)
    .innerJoin(schema.projects, eq(schema.statusPageCollectionMembers.projectId, schema.projects.id))
    .innerJoin(schema.statusPageCollections, eq(schema.statusPageCollectionMembers.collectionId, schema.statusPageCollections.id))
    .where(and(eq(schema.statusPageCollectionMembers.collectionId, collection.id), stillOwned))
    .orderBy(asc(schema.statusPageCollectionMembers.position), asc(schema.projects.slug));

  // Use only successful production deploys; preview activity and failed builds
  // are not relevant to a public page's last live deployment age.
  // One row per app: a public page must not read every release an app has ever had.
  const deploys = members.length === 0
    ? []
    : await db
        .select({ projectId: schema.deployments.projectId, createdAt: max(schema.deployments.createdAt) })
        .from(schema.deployments)
        .where(and(inArray(schema.deployments.projectId, members.map((member) => member.id)), eq(schema.deployments.env, "production"), eq(schema.deployments.state, "ready")))
        .groupBy(schema.deployments.projectId);
  const latestDeployByProject = new Map(deploys.map((deploy) => [deploy.projectId, deploy.createdAt!]));

  return {
    name: collection.name,
    updatedAt: collection.updatedAt.toISOString(),
    members: members.map((member) => ({
      slug: member.slug,
      name: member.name,
      monitorState: shownMonitorState(member),
      monitorSince: member.monitorSince?.toISOString() ?? null,
      lastDeployAge: latestDeployByProject.has(member.id)
        ? timeAgo(latestDeployByProject.get(member.id)!, now.getTime())
        : null,
    })),
  };
}
