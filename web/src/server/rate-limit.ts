import { and, eq, lt, or, sql } from "drizzle-orm";
import { trustProxyEnabled } from "@/server/config";
import { sha256Hex } from "@/server/crypto";
import { getDb, schema, withLockRetry } from "@/server/db";
import { HttpError } from "@/server/http";
import {
  RATE_LIMITS,
  admitRequest,
  pickClientIp,
  rateLimiter,
  refusalText,
  type IngressBucket,
  type RateBucket,
} from "@/server/rate-limit-core";

const PERSISTENT_BUCKETS = [
  "signIn",
  "passwordEmailSlow",
  "adminGrant",
  "emailVerifySend",
  "emailVerifyGuess",
] as const satisfies readonly RateBucket[];
export type PersistentRateBucket = (typeof PERSISTENT_BUCKETS)[number];

let lastPersistentCleanupAt = Number.NEGATIVE_INFINITY;
let persistentFailureLogged = false;

/** Re-exports the import-free limiter shared by the proxy and route helpers. */
export {
  INGRESS_BAN,
  RATE_LIMITS,
  SlidingWindowLimiter,
  admitRequest,
  pickClientIp,
  rateLimiter,
  type Admission,
  type IngressBucket,
  type RateBucket,
  type RateResult,
} from "@/server/rate-limit-core";

/** The caller's address under the TRUST_PROXY setting, or null when there is none to trust. */
export function clientIp(headers: Headers, socketAddress?: string | null): string | null {
  return pickClientIp(headers, trustProxyEnabled(), socketAddress);
}

function tooMany(what: string, retryAfterSeconds: number) {
  const seconds = retryAfterSeconds;
  return new HttpError(
    429,
    `Too many requests for ${what}. Wait ${seconds} second${seconds === 1 ? "" : "s"} and try again.`,
    "rate_limited",
    { "Retry-After": String(seconds) }
  );
}

/** Throw 429 if this key is already at the cap, without counting anything. */
export function assertRateRoom(bucket: RateBucket, key: string): void {
  const { limit, windowMs, what } = RATE_LIMITS[bucket];
  const limiter = rateLimiter();
  if (!limiter.isFull(`${bucket}:${key}`, limit, windowMs)) return;
  // A full key refuses without recording, so ask the limiter for the wait time.
  const probe = limiter.check(`${bucket}:${key}`, limit, windowMs);
  if (!probe.allowed) throw tooMany(what, probe.retryAfterSeconds);
}

/** Count one request for this user in this bucket, or throw 429 with a Retry-After header. */
export function enforceRateLimit(bucket: RateBucket, userId: string): void {
  const { limit, windowMs, what } = RATE_LIMITS[bucket];
  const result = rateLimiter().check(`${bucket}:${userId}`, limit, windowMs);
  if (result.allowed) return;
  throw tooMany(what, result.retryAfterSeconds);
}

/** Adds a cross-process counter after the in-memory gate; on storage failure, the in-memory result remains authoritative. */
export async function enforcePersistentRateLimit(bucket: PersistentRateBucket, key: string): Promise<void> {
  const { limit, windowMs, what } = RATE_LIMITS[bucket];
  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  let count: number | undefined;

  try {
    const db = await getDb();
    if (now - lastPersistentCleanupAt >= 60_000) {
      lastPersistentCleanupAt = now;
      const expiredWindows = PERSISTENT_BUCKETS.map((expiredBucket) =>
        and(
          eq(schema.rateLimitHits.bucket, expiredBucket),
          lt(schema.rateLimitHits.windowStart, now - RATE_LIMITS[expiredBucket].windowMs * 2)
        )
      );
      try {
        const expired = or(...expiredWindows);
        if (expired) await db.delete(schema.rateLimitHits).where(expired);
      } catch {
        logPersistentRateLimitFailure();
      }
    }

    const keyHash = sha256Hex(key);
    const rows = await withLockRetry(() =>
      db
        .insert(schema.rateLimitHits)
        .values({ bucket, keyHash, windowStart, count: 1 })
        .onConflictDoUpdate({
          target: [schema.rateLimitHits.bucket, schema.rateLimitHits.keyHash, schema.rateLimitHits.windowStart],
          set: { count: sql`${schema.rateLimitHits.count} + 1` },
        })
        .returning({ count: schema.rateLimitHits.count })
    );
    count = rows[0]?.count;
  } catch {
    logPersistentRateLimitFailure();
    return;
  }

  if (typeof count !== "number") {
    logPersistentRateLimitFailure();
    return;
  }
  if (count > limit) {
    const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
    throw tooMany(what, retryAfterSeconds);
  }
}

function logPersistentRateLimitFailure() {
  if (persistentFailureLogged) return;
  persistentFailureLogged = true;
  console.error("Persistent rate-limit storage failed; using the in-memory result.");
}

/** Apply address limits to routes skipped by the proxy, after their cheap refusals. */
export function enforceIngress(headers: Headers, bucket: IngressBucket): void {
  const adm = admitRequest(headers, { trustProxy: trustProxyEnabled(), bucket });
  if (!adm.refused) return;
  throw new HttpError(429, refusalText(adm.banned, adm.retryAfterSeconds), "rate_limited", {
    "Retry-After": String(adm.retryAfterSeconds),
  });
}
