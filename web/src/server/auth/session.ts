import { and, asc, eq, gt, inArray, isNull, lt, or } from "drizzle-orm";
import { audit } from "@/server/audit";
import { config } from "@/server/config";
import { getDb, schema, withLockRetry } from "@/server/db";
import { newId, randomToken, sha256Hex } from "@/server/crypto";

export const SESSION_COOKIE = "egg_session";
/** Default absolute lifetime; kept for existing imports and documentation pins. */
export const SESSION_DAYS = 30;
const SESSION_ACTIVITY_WRITE_INTERVAL_MS = 5 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
// OAuth state cookie names live in `@/server/auth/oauth-cookie`: they depend on
// whether APP_URL is HTTPS (__Host- prefix) and this module must not own them.

export type SessionUser = {
  id: string;
  name: string;
  email: string | null;
  hackClubId: string;
};

/** Older rows have no activity timestamp, so their creation time is their last known use. */
export function isSessionIdleExpired(
  row: { createdAt: Date; lastUsedAt: Date | null },
  now: Date,
  idleHours: number | undefined,
): boolean {
  return (
    idleHours !== undefined &&
    (row.lastUsedAt ?? row.createdAt).getTime() < now.getTime() - idleHours * HOUR_MS
  );
}

async function deleteExpiredSessions(
  db: Awaited<ReturnType<typeof getDb>>,
  now: Date,
  idleHours: number | undefined,
) {
  const expiredByAbsoluteAge = lt(schema.sessions.expiresAt, now);
  if (idleHours === undefined) {
    await db.delete(schema.sessions).where(expiredByAbsoluteAge);
    return;
  }
  const idleBefore = new Date(now.getTime() - idleHours * HOUR_MS);
  const expiredByIdle = or(
    lt(schema.sessions.lastUsedAt, idleBefore),
    and(isNull(schema.sessions.lastUsedAt), lt(schema.sessions.createdAt, idleBefore)),
  );
  await db.delete(schema.sessions).where(or(expiredByAbsoluteAge, expiredByIdle));
}

async function deleteSessionBestEffort(db: Awaited<ReturnType<typeof getDb>>, id: string) {
  try {
    await db.delete(schema.sessions).where(eq(schema.sessions.id, id));
  } catch {
    // Authentication has already failed closed; a later use or sign-in can retry cleanup.
  }
}

/** Throttle the activity write and guard it against a concurrent request updating the same row. */
async function touchSessionBestEffort(
  db: Awaited<ReturnType<typeof getDb>>,
  id: string,
  row: { createdAt: Date; lastUsedAt: Date | null },
  now: Date,
) {
  const lastUsedAt = row.lastUsedAt ?? row.createdAt;
  const updateBefore = new Date(now.getTime() - SESSION_ACTIVITY_WRITE_INTERVAL_MS);
  if (lastUsedAt.getTime() >= updateBefore.getTime()) return;

  try {
    await db
      .update(schema.sessions)
      .set({ lastUsedAt: now })
      .where(and(
        eq(schema.sessions.id, id),
        or(
          lt(schema.sessions.lastUsedAt, updateBefore),
          and(isNull(schema.sessions.lastUsedAt), lt(schema.sessions.createdAt, updateBefore)),
        ),
      ));
  } catch {
    // Activity tracking must never turn a valid authenticated request into an error.
  }
}

/** Insert or update the user for a Hack Club identity. */
export async function upsertUser(profile: {
  id: string;
  name: string;
  email: string | null;
  slackId: string | null;
  emailVerified?: boolean;
}): Promise<SessionUser> {
  const db = await getDb();
  // Store the email the way sign-in lookups normalize it (normalizeEmail):
  // a stored form with surrounding spaces or non-ASCII case could never match.
  const email = profile.email?.trim().toLowerCase().slice(0, 254) ?? null;
  const refresh = async (userId: string, hackClubId: string): Promise<SessionUser> => {
    await db
      .update(schema.users)
      .set({ name: profile.name, email, emailVerified: profile.emailVerified === true, slackId: profile.slackId })
      .where(eq(schema.users.id, userId));
    return { id: userId, name: profile.name, email, hackClubId };
  };
  const existing = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.hackClubId, profile.id))
    .get();

  if (existing) return refresh(existing.id, existing.hackClubId);

  const id = newId();
  const inserted = await db
    .insert(schema.users)
    .values({
      id,
      hackClubId: profile.id,
      name: profile.name,
      email,
      slackId: profile.slackId,
      emailVerified: profile.emailVerified === true,
      createdAt: new Date(),
    })
    .onConflictDoNothing()
    .returning({ id: schema.users.id });
  if (inserted.length === 0) {
    // Another first sign-in created this identity between our select and insert.
    const raced = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.hackClubId, profile.id))
      .get();
    if (raced) return refresh(raced.id, raced.hackClubId);
  }
  return { id, name: profile.name, email, hackClubId: profile.id };
}

/**
 * Returns the raw token to put in the cookie. Only its hash is stored. Pass the
 * token from the request's existing cookie as `replacing` at sign-in: every
 * sign-in gets a new token, and the one it replaces stops working.
 */
export async function createSession(
  userId: string,
  userAgent?: string | null,
  replacing?: string,
  options: { freshAuth?: boolean; /** @deprecated use `freshAuth` */ freshHackClubAuth?: boolean } = {}
): Promise<{ token: string; expiresAt: Date }> {
  const db = await getDb();
  const policy = config();
  const now = new Date();
  const token = randomToken(32);
  const expiresAt = new Date(now.getTime() + policy.SESSION_MAX_DAYS * 24 * 60 * 60 * 1000);
  const values = {
    id: sha256Hex(token),
    userId,
    expiresAt,
    createdAt: now,
    lastUsedAt: now,
    userAgent: userAgent?.slice(0, 200) ?? null,
    freshAuthAt: options.freshAuth || options.freshHackClubAuth ? now : null,
  };

  let trimmed = 0;
  const maxPerUser = policy.SESSION_MAX_PER_USER;
  if (maxPerUser !== undefined) {
    trimmed = await withLockRetry(() =>
      db.transaction(async (tx) => {
        if (replacing) await tx.delete(schema.sessions).where(eq(schema.sessions.id, sha256Hex(replacing)));
        const existing = await tx
          .select({
            id: schema.sessions.id,
            createdAt: schema.sessions.createdAt,
            expiresAt: schema.sessions.expiresAt,
            lastUsedAt: schema.sessions.lastUsedAt,
          })
          .from(schema.sessions)
          .where(eq(schema.sessions.userId, userId))
          .orderBy(asc(schema.sessions.createdAt), asc(schema.sessions.id));
        const active = existing.filter(
          (row) =>
            row.expiresAt.getTime() > now.getTime() &&
            !isSessionIdleExpired(row, now, policy.SESSION_IDLE_HOURS),
        );
        const remove = active.slice(0, Math.max(0, active.length - maxPerUser + 1));
        if (remove.length > 0) {
          await tx
            .delete(schema.sessions)
            .where(and(eq(schema.sessions.userId, userId), inArray(schema.sessions.id, remove.map((row) => row.id))));
        }
        await tx.insert(schema.sessions).values(values);
        return remove.length;
      }),
    );
  } else {
    if (replacing) await db.delete(schema.sessions).where(eq(schema.sessions.id, sha256Hex(replacing)));
    await db.insert(schema.sessions).values(values);
  }
  if (trimmed > 0) await audit(userId, "account.session_trimmed", null, { count: trimmed });

  // Opportunistic cleanup keeps the table small without a cron job.
  await deleteExpiredSessions(db, now, policy.SESSION_IDLE_HOURS);
  return { token, expiresAt };
}

export async function userForSessionToken(
  token: string | undefined,
  now = new Date(),
): Promise<SessionUser | null> {
  if (!token) return null;
  const db = await getDb();
  const policy = config();
  const id = sha256Hex(token);
  const row = await db
    .select({
      sessionId: schema.sessions.id,
      id: schema.users.id,
      name: schema.users.name,
      email: schema.users.email,
      hackClubId: schema.users.hackClubId,
      createdAt: schema.sessions.createdAt,
      lastUsedAt: schema.sessions.lastUsedAt,
    })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
    .where(
      and(
        eq(schema.sessions.id, id),
        gt(schema.sessions.expiresAt, now),
      ),
    )
    .get();
  if (!row) return null;
  if (isSessionIdleExpired(row, now, policy.SESSION_IDLE_HOURS)) {
    await deleteSessionBestEffort(db, row.sessionId);
    return null;
  }
  await touchSessionBestEffort(db, row.sessionId, row, now);
  return { id: row.id, name: row.name, email: row.email, hackClubId: row.hackClubId };
}

export async function deleteSession(token: string | undefined) {
  if (!token) return;
  const db = await getDb();
  await db.delete(schema.sessions).where(eq(schema.sessions.id, sha256Hex(token)));
}

export function sessionCookieOptions(expires: Date) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    expires,
  };
}

/** How long a sign-in counts as "just now" for sensitive switches, whichever method confirmed it. */
export const REAUTH_WINDOW_MS = 5 * 60 * 1000;

/** Record a fresh sign-in on this session. Only ever for the session's own user. */
export async function markFreshAuth(token: string, now = new Date()): Promise<void> {
  const db = await getDb();
  await db
    .update(schema.sessions)
    .set({ freshAuthAt: now })
    .where(eq(schema.sessions.id, sha256Hex(token)));
}

/**
 * True when this session confirmed its sign-in within the window (by Hack Club, the OpenID Connect
 * provider, or the account's password, whichever applies to the account).
 * Pass `userId` at every authorization call site so a fresh session belonging
 * to another account can never satisfy someone else's step-up check.
 */
export async function isFreshAuth(
  token: string | undefined,
  now = Date.now(),
  userId?: string
): Promise<boolean> {
  if (!token) return false;
  const db = await getDb();
  const policy = config();
  const nowDate = new Date(now);
  const id = sha256Hex(token);
  const row = await db
    .select({
      id: schema.sessions.id,
      freshAuthAt: schema.sessions.freshAuthAt,
      createdAt: schema.sessions.createdAt,
      lastUsedAt: schema.sessions.lastUsedAt,
    })
    .from(schema.sessions)
    .where(
      and(
        eq(schema.sessions.id, id),
        gt(schema.sessions.expiresAt, nowDate),
        ...(userId ? [eq(schema.sessions.userId, userId)] : []),
      )
    )
    .get();
  if (!row) return false;
  if (isSessionIdleExpired(row, nowDate, policy.SESSION_IDLE_HOURS)) {
    await deleteSessionBestEffort(db, row.id);
    return false;
  }
  await touchSessionBestEffort(db, row.id, row, nowDate);
  return !!row.freshAuthAt && now - row.freshAuthAt.getTime() <= REAUTH_WINDOW_MS;
}
