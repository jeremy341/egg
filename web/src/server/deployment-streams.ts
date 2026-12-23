import { HttpError } from "@/server/http";

/** Per-process per-user cap; each stream polls the database for up to fifteen minutes. */
export const MAX_DEPLOYMENT_STREAMS_PER_USER = 3;

/** Process-wide cap to bound database polling across all users. */
export const MAX_DEPLOYMENT_STREAMS_TOTAL = 24;

const KEY = Symbol.for("egg.deployment-streams");

function counts(): Map<string, number> {
  const g = globalThis as unknown as Record<symbol, Map<string, number> | undefined>;
  return (g[KEY] ??= new Map<string, number>());
}

/** Reserve a slot or throw 429; the returned release callback is idempotent. */
export function takeDeploymentStream(userId: string): () => void {
  const all = counts();
  let total = 0;
  for (const n of all.values()) total += n;
  if (total >= MAX_DEPLOYMENT_STREAMS_TOTAL) {
    throw new HttpError(
      429,
      "Too many deployment log streams are open. Wait for one to finish and try again.",
      "rate_limited",
      { "Retry-After": "30" }
    );
  }
  const mine = all.get(userId) ?? 0;
  if (mine >= MAX_DEPLOYMENT_STREAMS_PER_USER) {
    throw new HttpError(
      429,
      "Too many deployment log streams open. Wait for one to finish and try again.",
      "rate_limited",
      { "Retry-After": "30" }
    );
  }
  counts().set(userId, mine + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = (counts().get(userId) ?? 1) - 1;
    if (left > 0) counts().set(userId, left);
    else counts().delete(userId);
  };
}

export function deploymentStreamsInUse(): Record<string, number> {
  return Object.fromEntries(counts());
}

export function resetDeploymentStreams(): void {
  counts().clear();
}
