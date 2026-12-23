import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { z } from "zod";
import { audit } from "@/server/audit";
import { emitSecurityEvent } from "@/server/security-events";
import { config } from "@/server/config";
import { newId, randomToken, sha256Hex } from "@/server/crypto";
import { getDb, schema, type Db } from "@/server/db";
import { HttpError } from "@/server/http";
import { isInstanceAdmin } from "@/server/admin-identity";

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_SIGNUP_INVITE_DAYS = 7;
export const SIGNUP_INVITE_COOKIE = "egg_invite";

const createInput = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  days: z.number().int().min(1).max(365).optional(),
});

async function requireInstanceAdmin(actorId: string, action: string): Promise<void> {
  if (!(await isInstanceAdmin(actorId))) {
    throw new HttpError(403, `Only an instance administrator can ${action} signup invitations.`, "forbidden");
  }
}

/** Create an email-bound invite and reveal its raw token only in this response. */
export async function createSignupInvite(
  actorId: string,
  raw: unknown,
  now = new Date(),
): Promise<{ id: string; email: string; url: string; createdAt: Date; expiresAt: Date }> {
  await requireInstanceAdmin(actorId, "create");
  const { email, days = DEFAULT_SIGNUP_INVITE_DAYS } = createInput.parse(raw);
  const token = randomToken(32);
  const id = newId();
  const expiresAt = new Date(now.getTime() + days * DAY_MS);
  const db = await getDb();
  await db.insert(schema.signupInvites).values({
    id,
    email,
    tokenHash: sha256Hex(token),
    createdBy: actorId,
    createdAt: now,
    expiresAt,
    usedAt: null,
    usedBy: null,
  });
  await audit(actorId, "signup_invite.create", id, { days }, { level: "instance" });
  emitSecurityEvent({ type: "signup_invite.created", userId: actorId });
  const url = new URL("/login", config().APP_URL);
  url.searchParams.set("invite", token);
  return { id, email, url: url.toString(), createdAt: now, expiresAt };
}

/** List safe invite metadata. Neither the raw token nor its hash is selected. */
export async function listSignupInvites(actorId: string) {
  await requireInstanceAdmin(actorId, "list");
  const db = await getDb();
  const rows = await db
    .select({
      id: schema.signupInvites.id,
      email: schema.signupInvites.email,
      createdBy: schema.signupInvites.createdBy,
      createdAt: schema.signupInvites.createdAt,
      expiresAt: schema.signupInvites.expiresAt,
      usedAt: schema.signupInvites.usedAt,
      usedBy: schema.signupInvites.usedBy,
    })
    .from(schema.signupInvites)
    .orderBy(desc(schema.signupInvites.createdAt));
  await audit(actorId, "signup_invite.list", null, undefined, { level: "instance" });
  return rows;
}

/** Delete an unused invite. A spent invite is retained as a record of its use. */
export async function revokeSignupInvite(actorId: string, inviteId: string) {
  await requireInstanceAdmin(actorId, "revoke");
  if (!inviteId || inviteId.length > 100) throw new HttpError(400, "Invalid invitation id.", "validation");
  const db = await getDb();
  const removed = await db
    .delete(schema.signupInvites)
    .where(and(eq(schema.signupInvites.id, inviteId), isNull(schema.signupInvites.usedAt)))
    .returning({ id: schema.signupInvites.id });
  if (removed.length > 0) {
    await audit(actorId, "signup_invite.revoke", inviteId, undefined, { level: "instance" });
  }
  return { id: inviteId, revoked: removed.length === 1 };
}

/** Check a token without exposing whether it exists, expired, or has already been used. */
export async function isSignupInviteValid(token: string | null | undefined, now = new Date()): Promise<boolean> {
  if (!token || token.length > 200) return false;
  const db = await getDb();
  const row = await db
    .select({ id: schema.signupInvites.id })
    .from(schema.signupInvites)
    .where(and(
      eq(schema.signupInvites.tokenHash, sha256Hex(token)),
      isNull(schema.signupInvites.usedAt),
      gt(schema.signupInvites.expiresAt, now),
    ))
    .get();
  return Boolean(row);
}

export type SignupInviteWriter = Pick<Db, "update">;

/**
 * Atomically spend a matching invite. Call inside the same transaction that creates its user;
 * the conditional UPDATE makes concurrent attempts race for one changed row.
 */
export async function consumeSignupInvite(
  tx: SignupInviteWriter,
  email: string | null | undefined,
  token: string | null | undefined,
  userId: string,
  now = new Date(),
): Promise<string | null> {
  const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase().slice(0, 254) : "";
  if (!normalizedEmail || !token || token.length > 200) return null;
  const changed = await tx
    .update(schema.signupInvites)
    .set({ usedAt: now, usedBy: userId })
    .where(and(
      eq(schema.signupInvites.tokenHash, sha256Hex(token)),
      eq(schema.signupInvites.email, normalizedEmail),
      isNull(schema.signupInvites.usedAt),
      gt(schema.signupInvites.expiresAt, now),
    ))
    .returning({ id: schema.signupInvites.id });
  return changed[0]?.id ?? null;
}
