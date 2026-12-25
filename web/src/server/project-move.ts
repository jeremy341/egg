import { and, asc, eq, inArray } from "drizzle-orm";
import { createHash } from "node:crypto";
import { assertAccountCanWrite } from "@/server/account-standing";
import { assertCleanupAllowsWork } from "@/server/cleanup-guards";
import { getDb, schema, withLockRetry, type Db } from "@/server/db";
import type { OrgRole, ProjectRole } from "@/server/db/schema";
import { HttpError, notFound } from "@/server/http";
import { assertOrgRole, orgRoleAtLeast } from "@/server/organizations";
import { projectAccess, type ProjectAccess } from "@/server/permissions";

/**
 * Moving changes who can reach a project, so it takes rights on both sides, and
 * confirmation recomputes the preview digest and refuses stale plans.
 *
 * The project's owner never changes here. An organization's project is always owned
 * by one of its members, which is what lets leaving and removal be refused safely.
 */

export type LevelName = "admin" | "edit" | "view" | "none";

export type AccessChange = {
  userId: string;
  name: string;
  before: LevelName;
  after: LevelName;
  /** Where the larger of the two levels comes from: an organization role or a project role. */
  via: "org" | "project";
};

/** Most people named in one audit entry; the counts always cover everyone. */
const AUDIT_NAMES_MAX = 50;

export type MovePreview = {
  projectId: string;
  fromOrgId: string | null;
  toOrgId: string | null;
  /** People whose access would shrink. */
  losing: AccessChange[];
  /** People whose access would grow: the admins of the organization the project joins. */
  gaining: AccessChange[];
  /** People whose project role is deleted, so it cannot come back to life after a later move. */
  removedRoles: string[];
  /** Backups that would stop. This codebase has no backup feature yet, so this is always empty. */
  backups: { id: string; name: string }[];
  digest: string;
};

/** The database or an open transaction: confirm runs every check inside its own write. */
type Reader = Pick<Db, "select">;

function levelOf(access: ProjectAccess): LevelName {
  if (access.admin) return "admin";
  if (access.edit) return "edit";
  if (access.view) return "view";
  return "none";
}

const RANK: Record<LevelName, number> = { none: 0, view: 1, edit: 2, admin: 3 };

async function orgRoles(db: Reader, orgId: string | null): Promise<Map<string, OrgRole>> {
  if (orgId === null) return new Map();
  const rows = await db
    .select({ userId: schema.orgMembers.userId, role: schema.orgMembers.role })
    .from(schema.orgMembers)
    .where(eq(schema.orgMembers.orgId, orgId));
  return new Map(rows.map((row) => [row.userId, row.role]));
}

type Source = {
  owner: string;
  orgId: string | null;
  /** Everyone in the project's current organization. Empty for a personal project. */
  roles: Map<string, OrgRole>;
  projectRoles: Map<string, ProjectRole>;
};

/** Load the project and refuse anyone who may not take it out of where it is now. */
async function assertMayMoveOut(db: Reader, actorId: string, projectId: string): Promise<Source> {
  const project = await db
    .select({ owner: schema.projects.userId, orgId: schema.projects.orgId })
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId))
    .get();
  if (!project) throw notFound("Project not found");
  const roles = await orgRoles(db, project.orgId);
  const projectRoles = new Map(
    (
      await db
        .select({ userId: schema.projectMembers.userId, role: schema.projectMembers.role })
        .from(schema.projectMembers)
        .where(eq(schema.projectMembers.projectId, projectId))
    ).map((row) => [row.userId, row.role])
  );

  const access = projectAccess({
    isOwner: actorId === project.owner,
    hasOrg: project.orgId !== null,
    orgRole: roles.get(actorId) ?? null,
    projectRole: projectRoles.get(actorId) ?? null,
  });
  // Someone who cannot see the project learns nothing about it, not even where it is.
  if (!access.view) throw notFound("Project not found");
  if (actorId !== project.owner) {
    if (project.orgId === null) throw new HttpError(403, "Only the owner can move a personal project.", "forbidden");
    // A project admin role is not enough: the move takes the project away from the whole organization.
    if (!orgRoleAtLeast(roles.get(actorId) ?? null, "admin")) {
      throw new HttpError(403, "Only the project owner, or an owner or admin of its organization, can move this project.", "forbidden");
    }
  }
  return { owner: project.owner, orgId: project.orgId, roles, projectRoles };
}

/** Refuse a destination the actor does not run, or that the project's owner does not belong to. */
function assertMayMoveIn(actorId: string, owner: string, roles: Map<string, OrgRole>) {
  const role = roles.get(actorId) ?? null;
  // An organization the actor is not in looks the same as a missing one.
  if (role === null) throw notFound("Organization not found");
  if (!orgRoleAtLeast(role, "admin")) {
    throw new HttpError(403, "You need the admin role in the organization you are moving to.", "forbidden");
  }
  // Its admins would control an app that runs on the owner's server with the owner's secrets.
  if (!roles.has(owner)) {
    throw new HttpError(409, "The project's owner is not a member of that organization. Invite them first.", "conflict");
  }
}

type Computed = MovePreview & {
  owner: string;
  /** What the actor can do with the project once it has moved. */
  actorAfter: LevelName;
};

async function computeMove(db: Reader, actorId: string, projectId: string, toOrgId: string | null): Promise<Computed> {
  const source = await assertMayMoveOut(db, actorId, projectId);
  const fromOrgId = source.orgId;
  if (fromOrgId === toOrgId) throw new HttpError(400, "The project is already in that place.", "invalid");
  const targetRoles = await orgRoles(db, toOrgId);
  if (toOrgId !== null) assertMayMoveIn(actorId, source.owner, targetRoles);

  // A project role only survives when it works now and still works after the move. One that is
  // already dormant (its holder is outside the current organization) must not wake up.
  const removedRoles = [...source.projectRoles.keys()]
    .filter((id) => (fromOrgId !== null && !source.roles.has(id)) || (toOrgId !== null && !targetRoles.has(id)))
    .sort();
  const dropped = new Set(removedRoles);

  const admins = (roles: Map<string, OrgRole>) => [...roles].filter(([, role]) => orgRoleAtLeast(role, "admin")).map(([id]) => id);
  const candidates = new Set([...source.projectRoles.keys(), ...admins(source.roles), ...admins(targetRoles)]);
  candidates.delete(source.owner);

  const names = new Map<string, string>();
  if (candidates.size > 0) {
    const rows = await db
      .select({ id: schema.users.id, name: schema.users.name })
      .from(schema.users)
      .where(inArray(schema.users.id, [...candidates]));
    for (const row of rows) names.set(row.id, row.name);
  }

  const losing: AccessChange[] = [];
  const gaining: AccessChange[] = [];
  for (const userId of [...candidates].sort()) {
    const projectRole = source.projectRoles.get(userId) ?? null;
    const roleBefore = source.roles.get(userId) ?? null;
    const roleAfter = targetRoles.get(userId) ?? null;
    const before = levelOf(projectAccess({ isOwner: false, hasOrg: fromOrgId !== null, orgRole: roleBefore, projectRole }));
    const after = levelOf(
      projectAccess({ isOwner: false, hasOrg: toOrgId !== null, orgRole: roleAfter, projectRole: dropped.has(userId) ? null : projectRole })
    );
    if (RANK[after] === RANK[before]) continue;
    const shrinks = RANK[after] < RANK[before];
    (shrinks ? losing : gaining).push({
      userId,
      name: names.get(userId) ?? "Unknown",
      before,
      after,
      via: orgRoleAtLeast(shrinks ? roleBefore : roleAfter, "admin") ? "org" : "project",
    });
  }

  const backups: { id: string; name: string }[] = [];
  // Names are for display only: someone renaming themselves does not make a plan stale.
  const facts = (list: AccessChange[]) => list.map(({ userId, before, after, via }) => ({ userId, before, after, via }));
  // The owner is part of the plan: a handover in between changes who the destination has to trust.
  const digest = createHash("sha256")
    .update(JSON.stringify({ projectId, owner: source.owner, fromOrgId, toOrgId, losing: facts(losing), gaining: facts(gaining), removedRoles, backups }))
    .digest("hex");
  const actorAfter =
    actorId === source.owner
      ? "admin"
      : levelOf(
          projectAccess({
            isOwner: false,
            hasOrg: toOrgId !== null,
            orgRole: targetRoles.get(actorId) ?? null,
            projectRole: dropped.has(actorId) ? null : (source.projectRoles.get(actorId) ?? null),
          })
        );
  return { projectId, fromOrgId, toOrgId, losing, gaining, removedRoles, backups, digest, owner: source.owner, actorAfter };
}

/** Compute the preview. Pure reads; nothing is changed. */
export async function previewProjectMove(actorId: string, projectId: string, toOrgId: string | null): Promise<MovePreview> {
  const { owner: _owner, actorAfter: _actorAfter, ...preview } = await computeMove(await getDb(), actorId, projectId, toOrgId);
  void _owner;
  void _actorAfter;
  return preview;
}

export type MoveDestination = { orgId: string | null; name: string };

/** Where the actor could move this project: organizations they run that the owner belongs to, or back to personal. */
export async function listMoveDestinations(
  actorId: string,
  projectId: string
): Promise<{ current: MoveDestination; destinations: MoveDestination[] }> {
  const db = await getDb();
  const source = await assertMayMoveOut(db, actorId, projectId);
  const ownerOrgs = db
    .select({ orgId: schema.orgMembers.orgId })
    .from(schema.orgMembers)
    .where(eq(schema.orgMembers.userId, source.owner));
  const rows = await db
    .select({ orgId: schema.organizations.id, name: schema.organizations.name })
    .from(schema.orgMembers)
    .innerJoin(schema.organizations, eq(schema.organizations.id, schema.orgMembers.orgId))
    .where(
      and(
        eq(schema.orgMembers.userId, actorId),
        inArray(schema.orgMembers.role, ["owner", "admin"]),
        inArray(schema.orgMembers.orgId, ownerOrgs)
      )
    )
    .orderBy(asc(schema.organizations.name));
  const personal: MoveDestination = { orgId: null, name: "Personal" };
  if (source.orgId === null) return { current: personal, destinations: rows };
  const current = await db
    .select({ orgId: schema.organizations.id, name: schema.organizations.name })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, source.orgId))
    .get();
  return {
    current: current ?? { orgId: source.orgId, name: "Organization" },
    destinations: [personal, ...rows.filter((row) => row.orgId !== source.orgId)],
  };
}

export type OrgProjectRow = { id: string; name: string; ownerId: string; ownerName: string };

/** The projects an organization holds. Owners and admins only: other members see just the projects they have a role on. */
export async function listOrgProjects(actorId: string, orgId: string): Promise<OrgProjectRow[]> {
  await assertOrgRole(actorId, orgId, "admin");
  const db = await getDb();
  return db
    .select({ id: schema.projects.id, name: schema.projects.name, ownerId: schema.projects.userId, ownerName: schema.users.name })
    .from(schema.projects)
    .innerJoin(schema.users, eq(schema.users.id, schema.projects.userId))
    .where(eq(schema.projects.orgId, orgId))
    .orderBy(asc(schema.projects.name));
}

export type MoveResult = {
  fromOrgId: string | null;
  toOrgId: string | null;
  /** The actor's level afterwards. "none" means they just gave the project up and should leave its pages. */
  actorAccess: LevelName;
};

/**
 * Apply the move, but only if the preview still matches. A changed digest means
 * someone's access or the org set changed since the preview was shown. The checks,
 * the move, the role clean-up and the audit entries are one write transaction.
 */
export async function confirmProjectMove(
  actorId: string,
  projectId: string,
  toOrgId: string | null,
  digest: string,
  now = new Date()
): Promise<MoveResult> {
  const db = await getDb();
  return withLockRetry(() =>
    db.transaction(async (tx) => {
      const move = await computeMove(tx, actorId, projectId, toOrgId);
      if (move.digest !== digest) {
        throw new HttpError(409, "The access picture changed since you looked at it. Review the move again.", "conflict");
      }
      await assertAccountCanWrite(actorId, { db: tx });
      await assertCleanupAllowsWork(tx, move.owner, projectId);

      await tx.update(schema.projects).set({ orgId: toOrgId, updatedAt: now }).where(eq(schema.projects.id, projectId));
      if (move.removedRoles.length > 0) {
        await tx
          .delete(schema.projectMembers)
          .where(and(eq(schema.projectMembers.projectId, projectId), inArray(schema.projectMembers.userId, move.removedRoles)));
      }

      const { fromOrgId } = move;
      const entry = {
        userId: actorId,
        target: projectId,
        meta: JSON.stringify({
          from: fromOrgId ?? "personal",
          to: toOrgId ?? "personal",
          losing: move.losing.length,
          gaining: move.gaining.length,
          rolesRemoved: move.removedRoles.length,
          // Who, not just how many, so the log answers "who could suddenly see this?" later.
          gained: move.gaining.slice(0, AUDIT_NAMES_MAX).map((c) => c.userId),
          lost: move.losing.slice(0, AUDIT_NAMES_MAX).map((c) => c.userId),
        }),
        level: "organization" as const,
        at: now,
      };
      // Each organization the move touches gets its own entry, so neither log has a gap.
      await tx.insert(schema.auditLog).values({ ...entry, action: "project.move", orgId: fromOrgId ?? toOrgId });
      if (fromOrgId !== null && toOrgId !== null) {
        await tx.insert(schema.auditLog).values({ ...entry, action: "project.receive", orgId: toOrgId });
      }
      return { fromOrgId, toOrgId, actorAccess: move.actorAfter };
    })
  );
}
