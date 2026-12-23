import { and, eq, isNull, or } from "drizzle-orm";
import { getDb, schema } from "@/server/db";

/** Serializes builds per container across Egg workers. A stale lock is released only after SSH
 * confirms the prior build scope stopped and its files were removed. */
export const LOCK_STALE_AFTER_MS = 90_000;
export const LOCK_RENEW_EVERY_MS = 20_000;
export const LOCK_POLL_MS = 3_000;
/** How long a build waits for the build ahead of it before it gives up. */
export const LOCK_MAX_WAIT_MS = 30 * 60_000;

export class BuildLockError extends Error {}

/** The holder and last renewal of a lock that has gone stale. */
export type StaleLock = { holder: string; at: Date | null };

/** Take the lock if it is free or already ours. A stale lock is not taken here; see `takeOverBuildLock`. */
export async function tryAcquireBuildLock(
  serverId: string,
  holder: string,
  now = new Date()
): Promise<boolean> {
  const db = await getDb();
  const taken = await db
    .update(schema.servers)
    .set({ buildLockHolder: holder, buildLockAt: now })
    .where(
      and(
        eq(schema.servers.id, serverId),
        or(isNull(schema.servers.buildLockHolder), eq(schema.servers.buildLockHolder, holder))
      )
    )
    .returning({ id: schema.servers.id });
  return taken.length === 1;
}

/** Compare-and-swap the observed stale holder and timestamp; callers must first verify its remote build
 * has stopped. */
export async function takeOverBuildLock(
  serverId: string,
  stale: StaleLock,
  holder: string,
  now = new Date()
): Promise<boolean> {
  const db = await getDb();
  const taken = await db
    .update(schema.servers)
    .set({ buildLockHolder: holder, buildLockAt: now })
    .where(
      and(
        eq(schema.servers.id, serverId),
        eq(schema.servers.buildLockHolder, stale.holder),
        stale.at ? eq(schema.servers.buildLockAt, stale.at) : isNull(schema.servers.buildLockAt)
      )
    )
    .returning({ id: schema.servers.id });
  return taken.length === 1;
}

/** Keep the lock. False when it is no longer ours. */
export async function renewBuildLock(serverId: string, holder: string, now = new Date()): Promise<boolean> {
  const db = await getDb();
  const renewed = await db
    .update(schema.servers)
    .set({ buildLockAt: now })
    .where(and(eq(schema.servers.id, serverId), eq(schema.servers.buildLockHolder, holder)))
    .returning({ id: schema.servers.id });
  return renewed.length === 1;
}

/** Give the lock back. Does nothing if someone else holds it by now. */
export async function releaseBuildLock(serverId: string, holder: string): Promise<void> {
  const db = await getDb();
  await db
    .update(schema.servers)
    .set({ buildLockHolder: null, buildLockAt: null })
    .where(and(eq(schema.servers.id, serverId), eq(schema.servers.buildLockHolder, holder)));
}

export async function buildLockForServer(serverId: string) {
  const db = await getDb();
  return db.select({ holder: schema.servers.buildLockHolder, at: schema.servers.buildLockAt })
    .from(schema.servers).where(eq(schema.servers.id, serverId)).get();
}

export type BuildLockOptions = {
  signal?: AbortSignal;
  /** Called once, when the lock is taken by someone else and this build has to wait. */
  onWait?: () => void;
  /** Verify and clean up the stale holder's remote build before compare-and-swap takeover. */
  verifyStale?: (stale: StaleLock) => Promise<void>;
  pollMs?: number;
  maxWaitMs?: number;
  renewMs?: number;
  /** How long without a renewal makes a lock stale. Defaults to LOCK_STALE_AFTER_MS. */
  staleAfterMs?: number;
};

/** What the build running under the lock is given. */
export type BuildLockHandle = {
  /** Aborts when this build no longer holds the lock (it was taken over, or renewals kept failing). The build must stop. */
  lost: AbortSignal;
  /**
   * Call before throwing when the remote build could not be confirmed stopped. The lock is then
   * not released on that error: it goes stale, and the next build verifies and takes it over.
   */
  keep: () => void;
};

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

/** Run under the per-server build lock; cancellation stops waiting, and stale-lock takeover counts as waiting. */
export async function withBuildLock<T>(
  serverId: string,
  holder: string,
  options: BuildLockOptions,
  fn: (waited: boolean, lock: BuildLockHandle) => Promise<T>
): Promise<T> {
  const pollMs = options.pollMs ?? LOCK_POLL_MS;
  const maxWaitMs = options.maxWaitMs ?? LOCK_MAX_WAIT_MS;
  const staleAfterMs = options.staleAfterMs ?? LOCK_STALE_AFTER_MS;
  const startedAt = Date.now();
  let waited = false;

  for (;;) {
    if (options.signal?.aborted) throw new BuildLockError("The deployment was canceled.");
    if (await tryAcquireBuildLock(serverId, holder)) break;
    const lock = await buildLockForServer(serverId);
    // Released between the two reads: try again at once.
    if (!lock?.holder) continue;
    if (lock.holder.startsWith("recovery:")) {
      throw new BuildLockError("An operator recovery guard is present and must be resolved before another build can start.");
    }
    if (!lock.at || Date.now() - lock.at.getTime() >= staleAfterMs) {
      if (!options.verifyStale) {
        throw new BuildLockError(
          "The previous build lock expired, but its remote process could not be verified. The build was not started."
        );
      }
      const stale: StaleLock = { holder: lock.holder, at: lock.at ?? null };
      waited = true;
      await options.verifyStale(stale);
      if (options.signal?.aborted) throw new BuildLockError("The deployment was canceled.");
      if (await takeOverBuildLock(serverId, stale, holder)) break;
      // Someone else took it, or the holder renewed or released it while we checked: look again.
      continue;
    }
    if (!waited) {
      waited = true;
      options.onWait?.();
    }
    if (Date.now() - startedAt >= maxWaitMs) {
      throw new BuildLockError(
        "Another build has been running on this container for more than 30 minutes, so this one did not start. Your app is still running."
      );
    }
    await sleep(pollMs, options.signal);
  }

  const lostController = new AbortController();
  let lastRenewed = Date.now();
  const lose = () => {
    clearInterval(timer);
    lostController.abort();
  };
  const timer = setInterval(() => {
    void renewBuildLock(serverId, holder)
      .then((ok) => {
        // Refused: someone verified us stale and took the lock. Our build must stop.
        if (ok) lastRenewed = Date.now();
        else lose();
      })
      .catch(() => {
        // Could not tell. Past the stale time someone else may take the lock, so stop before that.
        if (Date.now() - lastRenewed >= staleAfterMs) lose();
      });
  }, options.renewMs ?? LOCK_RENEW_EVERY_MS);

  let kept = false;
  let failed = false;
  try {
    return await fn(waited, { lost: lostController.signal, keep: () => (kept = true) });
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    clearInterval(timer);
    // Kept on an error whose remote stop was not confirmed: nobody renews it, so it goes stale.
    if (!(failed && kept)) await releaseBuildLock(serverId, holder).catch(() => {});
  }
}
