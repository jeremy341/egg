import { and, asc, desc, eq, gt, inArray, ne } from "drizzle-orm";
import { audit } from "@/server/audit";
import { emitSecurityEvent } from "@/server/security-events";
import { keyedDigestHex, sha256Hex } from "@/server/crypto";
import { getDb, schema } from "@/server/db";
import { HttpError, notFound } from "@/server/http";
import { terminals } from "@/server/terminal";
import { assertNoCleanupDeletion } from "@/server/cleanup-guards";
import { config } from "@/server/config";
import { isSessionIdleExpired, REAUTH_WINDOW_MS } from "@/server/auth/session";

/** Everything the account page shows and changes. */

export type SessionRow = {
  handle: string;
  createdAt: Date;
  lastUsedAt: Date;
  expiresAt: Date;
  userAgent: string | null;
  current: boolean;
  freshlyAuthenticated: boolean;
};

/** A short, purpose-keyed identifier that can never be used as the session cookie. */
export function sessionHandle(sessionId: string): string {
  return keyedDigestHex("account-session-handle", sessionId).slice(0, 24);
}

export async function listSessions(userId: string, currentToken: string | undefined): Promise<SessionRow[]> {
  const db = await getDb();
  const currentId = currentToken ? sha256Hex(currentToken) : null;
  const now = new Date();
  const idleHours = config().SESSION_IDLE_HOURS;
  const rows = await db
    .select()
    .from(schema.sessions)
    .where(eq(schema.sessions.userId, userId))
    .orderBy(desc(schema.sessions.createdAt));
  return rows
    .filter((r) => r.expiresAt.getTime() > now.getTime() && !isSessionIdleExpired(r, now, idleHours))
    .map((r) => ({
      handle: sessionHandle(r.id),
      createdAt: r.createdAt,
      lastUsedAt: r.lastUsedAt ?? r.createdAt,
      expiresAt: r.expiresAt,
      userAgent: r.userAgent,
      current: r.id === currentId,
      freshlyAuthenticated: !!r.freshAuthAt && now.getTime() - r.freshAuthAt.getTime() <= REAUTH_WINDOW_MS,
    }));
}

export async function revokeSession(userId: string, handle: string, currentToken: string | undefined) {
  if (!/^[a-f0-9]{24}$/.test(handle)) throw notFound("Session not found");
  const db = await getDb();
  const currentId = currentToken ? sha256Hex(currentToken) : null;
  const now = new Date();
  const idleHours = config().SESSION_IDLE_HOURS;
  const owned = await db
    .select({
      id: schema.sessions.id,
      createdAt: schema.sessions.createdAt,
      lastUsedAt: schema.sessions.lastUsedAt,
    })
    .from(schema.sessions)
    .where(and(eq(schema.sessions.userId, userId), gt(schema.sessions.expiresAt, now)));
  const matching = owned.filter((session) =>
    !isSessionIdleExpired(session, now, idleHours) && sessionHandle(session.id) === handle
  );
  if (matching.length !== 1) throw notFound("Session not found");
  const sessionId = matching[0].id;
  if (currentId && currentId === sessionId) {
    throw new HttpError(400, "That is the session you are using. Sign out instead.", "validation");
  }
  const gone = await db
    .delete(schema.sessions)
    .where(and(eq(schema.sessions.id, sessionId), eq(schema.sessions.userId, userId)))
    .returning({ id: schema.sessions.id });
  if (gone.length === 0) throw notFound("Session not found");
  // A terminal belongs to the account, not to one browser: revoking a session closes them all.
  await terminals().closeAllForUser(userId, "signed-out");
  await audit(userId, "account.session_revoke");
}

/** Sign out everywhere except this browser. */
export async function revokeOtherSessions(userId: string, currentToken: string | undefined) {
  const db = await getDb();
  const keep = currentToken ? sha256Hex(currentToken) : "";
  const gone = await db
    .delete(schema.sessions)
    .where(and(eq(schema.sessions.userId, userId), ne(schema.sessions.id, keep)))
    .returning({ id: schema.sessions.id });
  if (gone.length > 0) await terminals().closeAllForUser(userId, "signed-out");
  await audit(userId, "account.sessions_revoke_all", null, { count: gone.length });
  emitSecurityEvent({ type: "sessions.revoked_all", userId });
  return gone.length;
}

export async function listInstallations(userId: string) {
  const db = await getDb();
  return db
    .select()
    .from(schema.githubInstallations)
    .where(eq(schema.githubInstallations.userId, userId));
}

/** A short, readable name for a browser, from its user agent. */
export function browserLabel(ua: string | null): string {
  if (!ua) return "Unknown browser";
  const os = /Windows/.test(ua)
    ? "Windows"
    : /iPhone|iPad/.test(ua)
      ? "iOS"
      : /Android/.test(ua)
        ? "Android"
        : /Mac OS X/.test(ua)
          ? "macOS"
          : /Linux/.test(ua)
            ? "Linux"
            : null;
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  return os ? `${browser} on ${os}` : browser;
}

/**
 * Delete the account and everything under it. Apps already running on a Nest
 * container are left alone: we stop managing them, we do not remove them.
 */
export async function deleteAccount(userId: string, userName: string, typedName: unknown) {
  await assertNoCleanupDeletion(userId);
  if (typeof typedName !== "string" || typedName.trim() !== userName.trim()) {
    throw new HttpError(400, "Type your name exactly to confirm.", "validation");
  }
  // Close first (and wait for its audit entry) so nothing is written after the account is gone.
  await terminals().closeAllForUser(userId, "signed-out");
  const db = await getDb();
  await db.transaction(async (tx) => {
    // A cleanup may have been scheduled while terminal closure was awaited.
    // Keep the check in the write transaction so its credentials and progress survive.
    const cleanup = await tx.select({ id: schema.cleanupJobs.id }).from(schema.cleanupJobs)
      .where(and(eq(schema.cleanupJobs.userId, userId), inArray(schema.cleanupJobs.state, ["draining", "running", "failed"]))).get();
    if (cleanup) throw new HttpError(409, "Finish the pending cleanup before deleting account records.", "cleanup_in_progress");

    const account = await tx.select({ email: schema.users.email }).from(schema.users)
      .where(eq(schema.users.id, userId)).get();
    if (account?.email) {
      await tx.delete(schema.emailLoginCodes).where(eq(schema.emailLoginCodes.email, account.email));
    }

    // Login links for other accounts may have been issued by this user. Keep those links working, but remove
    // the deleted account id from their non-FK creator field. Links addressed to this account cascade below.
    await tx.update(schema.loginLinks).set({ createdBy: "deleted" })
      .where(eq(schema.loginLinks.createdBy, userId));

    // An organization requires an owner. Promote a remaining member before deleting the old owner; an empty
    // organization can go away because its projects detach with SET NULL and remain with their own users.
    const ownedOrganizations = await tx.select({ id: schema.organizations.id })
      .from(schema.organizations).where(eq(schema.organizations.ownerId, userId));
    for (const organization of ownedOrganizations) {
      const members = await tx.select({
        userId: schema.orgMembers.userId,
        role: schema.orgMembers.role,
      })
        .from(schema.orgMembers)
        .where(and(eq(schema.orgMembers.orgId, organization.id), ne(schema.orgMembers.userId, userId)))
        .orderBy(asc(schema.orgMembers.createdAt), asc(schema.orgMembers.userId));
      const successor = members.find((member) => member.role === "owner") ?? members[0];
      if (!successor) {
        await tx.delete(schema.organizations).where(eq(schema.organizations.id, organization.id));
        continue;
      }
      if (successor.role !== "owner") {
        await tx.update(schema.orgMembers).set({ role: "owner" }).where(and(
          eq(schema.orgMembers.orgId, organization.id),
          eq(schema.orgMembers.userId, successor.userId),
        ));
      }
      await tx.update(schema.organizations).set({ ownerId: successor.userId, updatedAt: new Date() })
        .where(eq(schema.organizations.id, organization.id));
    }

    // Projects can restrict deletion of provider and registry credentials, so remove owned projects first.
    await tx.delete(schema.projects).where(eq(schema.projects.userId, userId));

    // Idempotency responses are scoped to API token ids rather than user_id, so remove this user's cached answers.
    const tokenIds = await tx.select({ id: schema.apiTokens.id }).from(schema.apiTokens)
      .where(eq(schema.apiTokens.userId, userId));
    if (tokenIds.length) {
      await tx.delete(schema.idempotencyKeys).where(inArray(schema.idempotencyKeys.scope, tokenIds.map((token) => token.id)));
    }

    // Keep another actor's audit event, but remove this account id if it was its target.
    await tx.update(schema.auditLog).set({ target: "Deleted account" })
      .where(eq(schema.auditLog.target, userId));
    await tx.delete(schema.auditLog).where(eq(schema.auditLog.userId, userId));
    await tx.delete(schema.users).where(eq(schema.users.id, userId));
  });
}
