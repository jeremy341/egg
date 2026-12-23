import { and, eq, gt, isNull } from "drizzle-orm";
import { audit } from "@/server/audit";
import { newId, randomToken, sha256Hex } from "@/server/crypto";
import { getDb, schema } from "@/server/db";
import { HttpError, notFound } from "@/server/http";

export const DEFAULT_LOGIN_LINK_TTL_MS = 15 * 60 * 1000;
export const MAX_LOGIN_LINK_TTL_MS = 24 * 60 * 60 * 1000;

/** Create a link for an existing account. Only the returned token can be put in the URL. */
export async function createLoginLink(
  userId: string,
  { createdBy, ttlMs = DEFAULT_LOGIN_LINK_TTL_MS }: { createdBy: string; ttlMs?: number },
): Promise<string> {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_LOGIN_LINK_TTL_MS) {
    throw new HttpError(400, "Login-link expiry must be between 1 ms and 24 hours.", "validation");
  }

  const db = await getDb();
  const account = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, userId)).get();
  if (!account) throw notFound();

  const token = randomToken(32);
  const now = new Date();
  await db.insert(schema.loginLinks).values({
    id: newId(),
    userId,
    tokenHash: sha256Hex(token),
    createdBy,
    createdAt: now,
    expiresAt: new Date(now.getTime() + ttlMs),
    usedAt: null,
  });
  await audit(createdBy, "auth.login_link_create", userId, {
    minutes: Math.ceil(ttlMs / 60_000),
  }, { level: "instance" });
  return token;
}

/** Links minted by the host CLI carry this creator; only those start a freshly authenticated session. */
export const HOST_CLI_CREATOR = "host-cli";

/**
 * Atomically spend a link. The conditional update lets at most one concurrent request win.
 * `hostIssued` is true only for a link made on the host: a link an administrator made in the app
 * signs the person in but does not count as a fresh sign-in, so it cannot unlock sensitive steps.
 */
export async function redeemLoginLinkDetailed(token: string): Promise<{ userId: string; hostIssued: boolean } | null> {
  if (!token || token.length > 200) return null;
  const db = await getDb();
  const now = new Date();
  const updated = await db
    .update(schema.loginLinks)
    .set({ usedAt: now })
    .where(and(
      eq(schema.loginLinks.tokenHash, sha256Hex(token)),
      isNull(schema.loginLinks.usedAt),
      gt(schema.loginLinks.expiresAt, now),
    ))
    .returning({ userId: schema.loginLinks.userId, createdBy: schema.loginLinks.createdBy })
    .get();
  return updated ? { userId: updated.userId, hostIssued: updated.createdBy === HOST_CLI_CREATOR } : null;
}

export async function redeemLoginLink(token: string): Promise<string | null> {
  return (await redeemLoginLinkDetailed(token))?.userId ?? null;
}
