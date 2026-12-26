import { and, desc, eq, isNull, type SQL } from "drizzle-orm";
import { audit } from "@/server/audit";
import { config } from "@/server/config";
import { newId, randomToken, sha256Hex } from "@/server/crypto";
import { getDb, schema, withLockRetry, type Db } from "@/server/db";
import { HttpError, notFound } from "@/server/http";
import { cancelInvitation, createInvitation } from "@/server/invitations";
import { assertOrgRole, orgRoleAtLeast, orgRoleOf, removeOrgMember } from "@/server/organizations";

/**
 * SCIM 2.0 provisioning for organizations: the service behind `/api/scim/v2`.
 *
 * Rules this module enforces (scim.test.ts pins them):
 * - A SCIM token acts only inside its own organization. Every lookup is scoped to it, so another
 *   organization's user id answers "not found".
 * - SCIM never creates an account and never attaches an existing account because an email matches.
 *   Provisioning sends an ordinary organization invitation. The person joins only by accepting it while
 *   signed in with that verified email, so the signup policy still governs anyone without an account.
 * - SCIM adds members only as `member`. It deprovisions only members and guests. It never grants owner
 *   or admin, and never changes or removes an owner or admin, so the last owner is never touched.
 * - Deprovisioning removes the membership and nothing else: not the account, its projects or its other
 *   memberships. A member who owns projects in the organization is refused until they are moved.
 */

export const SCIM_TOKEN_PREFIX = "egg_scim_";
export const SCIM_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
export const SCIM_EXTENSION_SCHEMA = "urn:egg:params:scim:schemas:extension:1.0:User";
const WWW_AUTHENTICATE = { "WWW-Authenticate": "Bearer" };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HOUR_MS = 3_600_000;

type ScimTokenRow = typeof schema.orgScimTokens.$inferSelect;

export type ScimTokenSummary = {
  id: string;
  prefix: string;
  createdBy: string;
  createdAt: string;
  lastUsedAt: string | null;
};

function summarizeToken(row: ScimTokenRow): ScimTokenSummary {
  return {
    id: row.id,
    prefix: row.prefix,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
  };
}

async function activeTokenRow(db: Pick<Db, "select">, orgId: string): Promise<ScimTokenRow | undefined> {
  return db
    .select()
    .from(schema.orgScimTokens)
    .where(and(eq(schema.orgScimTokens.orgId, orgId), isNull(schema.orgScimTokens.revokedAt)))
    .orderBy(desc(schema.orgScimTokens.createdAt))
    .limit(1)
    .get();
}

/** The organization's active SCIM token, without its secret. Owners and admins only. */
export async function getScimToken(actorId: string, orgId: string): Promise<ScimTokenSummary | null> {
  await assertOrgRole(actorId, orgId, "admin");
  const row = await activeTokenRow(await getDb(), orgId);
  return row ? summarizeToken(row) : null;
}

/**
 * Create the organization's SCIM token, or rotate it: the previous token stops working in the same
 * transaction. Owners and admins only. The secret is returned once and never stored.
 */
export async function issueScimToken(actorId: string, orgId: string, now = new Date()) {
  await assertOrgRole(actorId, orgId, "admin");
  const db = await getDb();
  const secret = `${SCIM_TOKEN_PREFIX}${randomToken(32)}`;
  const row: ScimTokenRow = {
    id: newId(),
    orgId,
    prefix: secret.slice(0, SCIM_TOKEN_PREFIX.length + 6),
    hash: sha256Hex(secret),
    createdBy: actorId,
    createdAt: now,
    lastUsedAt: null,
    revokedAt: null,
  };
  const rotated = await withLockRetry(() =>
    db.transaction(async (tx) => {
      const revoked = await tx
        .update(schema.orgScimTokens)
        .set({ revokedAt: now })
        .where(and(eq(schema.orgScimTokens.orgId, orgId), isNull(schema.orgScimTokens.revokedAt)))
        .returning({ id: schema.orgScimTokens.id });
      await tx.insert(schema.orgScimTokens).values(row);
      return revoked.length > 0;
    })
  );
  await audit(actorId, rotated ? "org.scim.rotate" : "org.scim.create", row.id, undefined, { level: "organization", orgId });
  return { token: summarizeToken(row), secret, rotated };
}

/** Revoke the organization's SCIM token at once. Owners and admins only. */
export async function revokeScimToken(actorId: string, orgId: string, now = new Date()): Promise<void> {
  await assertOrgRole(actorId, orgId, "admin");
  const db = await getDb();
  const revoked = await db
    .update(schema.orgScimTokens)
    .set({ revokedAt: now })
    .where(and(eq(schema.orgScimTokens.orgId, orgId), isNull(schema.orgScimTokens.revokedAt)))
    .returning({ id: schema.orgScimTokens.id });
  if (revoked.length === 0) throw notFound("No active SCIM token for this organization");
  await audit(actorId, "org.scim.revoke", revoked[0].id, undefined, { level: "organization", orgId });
}

export type ScimPrincipal = { orgId: string; tokenId: string; actorId: string };

function unauthorized(): HttpError {
  return new HttpError(401, "That SCIM token is not valid.", "unauthorized", WWW_AUTHENTICATE);
}

/**
 * Resolve a SCIM bearer token. Unknown, revoked and wrong-prefix tokens all fail the same way. So does a
 * token whose creator is suspended or no longer an owner or admin: the token acts with its creator's authority.
 */
export async function scimPrincipalFor(secret: string | null, now = new Date()): Promise<ScimPrincipal> {
  if (!secret || !secret.startsWith(SCIM_TOKEN_PREFIX)) throw unauthorized();
  const db = await getDb();
  const row = await db
    .select()
    .from(schema.orgScimTokens)
    .where(eq(schema.orgScimTokens.hash, sha256Hex(secret)))
    .get();
  if (!row || row.revokedAt) throw unauthorized();
  const creator = await db
    .select({ status: schema.users.status })
    .from(schema.users)
    .where(eq(schema.users.id, row.createdBy))
    .get();
  if (!creator || creator.status === "suspended") throw unauthorized();
  if (!orgRoleAtLeast(await orgRoleOf(row.createdBy, row.orgId, db), "admin")) throw unauthorized();
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > HOUR_MS) {
    await db.update(schema.orgScimTokens).set({ lastUsedAt: now }).where(eq(schema.orgScimTokens.id, row.id));
  }
  return { orgId: row.orgId, tokenId: row.id, actorId: row.createdBy };
}

// ------------------------------------------------------------------ users

/**
 * One SCIM user is one invitation to the organization. Its id is the invitation's id. It is active when
 * the person accepted it and still holds the membership. A re-provisioned person gets a new invitation and
 * so a new id; the response carries it.
 */
export type ScimUser = { id: string; email: string; active: boolean; createdAt: Date };

type InviteRow = {
  id: string;
  email: string;
  createdAt: Date;
  acceptedAt: Date | null;
  cancelledAt: Date | null;
  expiresAt: Date;
  /** The membership this invitation produced, if the person still holds it. */
  memberId: string | null;
};

/** Invitations in one organization, newest first, each with the membership it produced. */
async function inviteRows(db: Pick<Db, "select">, orgId: string, where?: SQL): Promise<InviteRow[]> {
  return db
    .select({
      id: schema.invitations.id,
      email: schema.invitations.email,
      createdAt: schema.invitations.createdAt,
      acceptedAt: schema.invitations.acceptedAt,
      cancelledAt: schema.invitations.cancelledAt,
      expiresAt: schema.invitations.expiresAt,
      memberId: schema.orgMembers.userId,
    })
    .from(schema.invitations)
    .leftJoin(
      schema.orgMembers,
      and(eq(schema.orgMembers.orgId, schema.invitations.orgId), eq(schema.orgMembers.userId, schema.invitations.acceptedBy))
    )
    .where(where ? and(eq(schema.invitations.orgId, orgId), where) : eq(schema.invitations.orgId, orgId))
    .orderBy(desc(schema.invitations.createdAt), desc(schema.invitations.id));
}

/** The newest invitation per address. Rows arrive newest first. */
function currentPerEmail(rows: InviteRow[]): InviteRow[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.email)) return false;
    seen.add(row.email);
    return true;
  });
}

function isPending(row: InviteRow, now: Date): boolean {
  return !row.acceptedAt && !row.cancelledAt && row.expiresAt.getTime() > now.getTime();
}

function toUser(row: InviteRow): ScimUser {
  return { id: row.id, email: row.email, active: row.memberId !== null, createdAt: row.createdAt };
}

/** A SCIM userName is an email address, stored in the form invitations use. */
export function normalizeUserName(value: unknown): string {
  if (typeof value !== "string") throw new HttpError(400, "userName must be an email address.", "invalidValue");
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) throw new HttpError(400, "userName must be an email address.", "invalidValue");
  return email;
}

export async function listScimUsers(
  p: ScimPrincipal,
  options: { email?: string; startIndex: number; count: number }
): Promise<{ total: number; users: ScimUser[] }> {
  const db = await getDb();
  const where: SQL | undefined = options.email === undefined ? undefined : eq(schema.invitations.email, options.email);
  // Oldest first, so the pages do not shift as people are added.
  const users = currentPerEmail(await inviteRows(db, p.orgId, where)).map(toUser).reverse();
  const from = options.startIndex - 1;
  return { total: users.length, users: users.slice(from, from + options.count) };
}

async function findInviteRow(db: Pick<Db, "select">, orgId: string, id: string): Promise<InviteRow> {
  const [row] = await inviteRows(db, orgId, eq(schema.invitations.id, id));
  if (!row) throw notFound("User not found");
  return row;
}

export async function getScimUser(p: ScimPrincipal, id: string): Promise<ScimUser> {
  return toUser(await findInviteRow(await getDb(), p.orgId, id));
}

export type ScimUserResult = { user: ScimUser; inviteLink?: string };

/**
 * Provision a user: invite the address to the organization as a member. Refused with 409 when the
 * address already holds a membership or has a pending invitation. Creates no account.
 */
export async function provisionScimUser(p: ScimPrincipal, userName: unknown, now = new Date()): Promise<ScimUserResult> {
  const email = normalizeUserName(userName);
  const db = await getDb();
  const current = currentPerEmail(await inviteRows(db, p.orgId, eq(schema.invitations.email, email)))[0];
  if (current && (current.memberId !== null || isPending(current, now))) {
    throw new HttpError(409, "A user with this userName already exists in the organization.", "uniqueness");
  }
  const invited = await createInvitation(p.actorId, p.orgId, { email, role: "member" }, now);
  await audit(p.actorId, "org.scim.provision", invited.id, undefined, { level: "organization", orgId: p.orgId });
  return {
    user: { id: invited.id, email, active: false, createdAt: now },
    inviteLink: invited.delivery === "link" ? invited.link : undefined,
  };
}

/** Set or clear membership for one SCIM user. Members and guests only are ever removed. */
async function applyActive(p: ScimPrincipal, row: InviteRow, active: boolean, now: Date): Promise<ScimUserResult> {
  if (active) {
    if (row.memberId !== null || isPending(row, now)) return { user: toUser(row) };
    // Cancelled, expired, or deprovisioned earlier: issue a new invitation.
    const invited = await createInvitation(p.actorId, p.orgId, { email: row.email, role: "member" }, now);
    return {
      user: { id: invited.id, email: row.email, active: false, createdAt: now },
      inviteLink: invited.delivery === "link" ? invited.link : undefined,
    };
  }

  if (row.memberId !== null) {
    const role = await orgRoleOf(row.memberId, p.orgId);
    if (role !== "member" && role !== "guest") {
      throw new HttpError(403, "SCIM can only deprovision members and guests. Change owners and admins in Egg.", "forbidden");
    }
    await removeOrgMember(p.actorId, p.orgId, row.memberId);
  } else if (isPending(row, now)) {
    await cancelInvitation(p.actorId, row.id, now);
  }
  return { user: { ...toUser(row), active: false } };
}

export type ScimUserChanges = { active?: boolean; userName?: string };

/** Apply a replace or patch. userName is immutable; other attributes are not stored and are ignored. */
export async function updateScimUser(p: ScimPrincipal, id: string, changes: ScimUserChanges, now = new Date()): Promise<ScimUserResult> {
  const row = await findInviteRow(await getDb(), p.orgId, id);
  if (changes.userName !== undefined && normalizeUserName(changes.userName) !== row.email) {
    throw new HttpError(400, "userName cannot be changed. Deprovision this user and provision a new one.", "mutability");
  }
  if (changes.active === undefined) return { user: toUser(row) };
  return applyActive(p, row, changes.active, now);
}

export async function deleteScimUser(p: ScimPrincipal, id: string, now = new Date()): Promise<void> {
  const row = await findInviteRow(await getDb(), p.orgId, id);
  await applyActive(p, row, false, now);
}

/** Read the `active` flag from a SCIM value: a JSON boolean, or the strings "true" and "false". */
function activeValue(value: unknown): boolean {
  if (value === true || value === false) return value;
  if (typeof value === "string" && /^(true|false)$/i.test(value)) return value.toLowerCase() === "true";
  throw new HttpError(400, "active must be true or false.", "invalidValue");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The changes a PUT body asks for. */
export function scimChangesFromBody(body: unknown): ScimUserChanges {
  if (!isRecord(body)) throw new HttpError(400, "Request body must be a SCIM User object.", "invalidSyntax");
  const changes: ScimUserChanges = {};
  if (body.userName !== undefined) changes.userName = normalizeUserName(body.userName);
  if (body.active !== undefined) changes.active = activeValue(body.active);
  return changes;
}

/** The changes a PatchOp body asks for. Only `active` and `userName` are read; other attributes are ignored. */
export function scimPatchChanges(body: unknown): ScimUserChanges {
  if (!isRecord(body) || !Array.isArray(body.Operations) || body.Operations.length === 0) {
    throw new HttpError(400, "A PatchOp body needs a non-empty Operations list.", "invalidSyntax");
  }
  const changes: ScimUserChanges = {};
  const apply = (name: string, value: unknown) => {
    const attribute = name.toLowerCase();
    if (attribute === "active") changes.active = activeValue(value);
    if (attribute === "username") changes.userName = normalizeUserName(value);
  };
  for (const operation of body.Operations) {
    const kind = isRecord(operation) && typeof operation.op === "string" ? operation.op.toLowerCase() : "";
    if (!isRecord(operation) || (kind !== "replace" && kind !== "add")) {
      throw new HttpError(400, "Only replace and add operations are supported.", "invalidSyntax");
    }
    if (typeof operation.path === "string") {
      apply(operation.path, operation.value);
    } else if (isRecord(operation.value)) {
      for (const [name, value] of Object.entries(operation.value)) apply(name, value);
    } else {
      throw new HttpError(400, "Each operation without a path needs an object value.", "invalidSyntax");
    }
  }
  return changes;
}

/** The SCIM User resource for one user. Only the email, the flag and the id are stored, so nothing else is returned. */
export function scimUserResource(user: ScimUser): Record<string, unknown> {
  return {
    schemas: [SCIM_USER_SCHEMA],
    id: user.id,
    userName: user.email,
    emails: [{ value: user.email, primary: true, type: "work" }],
    active: user.active,
    meta: { resourceType: "User", location: `${scimBaseUrl()}/Users/${user.id}` },
  };
}

/**
 * When no mail is configured, a new invitation's link is returned once so the administrator can deliver it.
 * The link is a single-use invitation, and it works only for the invited address.
 */
export function withInviteLink(resource: Record<string, unknown>, inviteLink?: string): Record<string, unknown> {
  if (!inviteLink) return resource;
  return {
    ...resource,
    schemas: [...(resource.schemas as string[]), SCIM_EXTENSION_SCHEMA],
    [SCIM_EXTENSION_SCHEMA]: { inviteLink },
  };
}

// ------------------------------------------------------ discovery document

export function serviceProviderConfig() {
  return {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: 200 },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [
      {
        type: "oauthbearertoken",
        name: "Organization SCIM token",
        description: "A bearer token created by an organization owner or admin under the organization's SCIM settings.",
        primary: true,
      },
    ],
  };
}

/** The base URL that SCIM `meta.location` values use. */
export function scimBaseUrl(): string {
  return `${config().APP_URL.replace(/\/$/, "")}/api/scim/v2`;
}
