import { audit } from "@/server/audit";
import { HttpError } from "@/server/http";
import { getServerForUser, withServerSession } from "@/server/servers";
import { SshError } from "@/server/ssh/connection";

/**
 * Clearing Docker's build cache on one server. The only command that changes anything is
 * `docker builder prune`: it deletes cache records that nothing is using, and it cannot remove
 * an image, a container, a volume or a network.
 */

const NO_DOCKER = 90;
const DOCKER_UNREACHABLE = 91;

/** Pruning a large cache takes minutes on a small disk. */
const TIMEOUT_MS = 5 * 60_000;

export const CLEAR_BUILD_CACHE_SCRIPT = [
  "set -o pipefail",
  `command -v docker >/dev/null 2>&1 || exit ${NO_DOCKER}`,
  `docker version >/dev/null 2>&1 || exit ${DOCKER_UNREACHABLE}`,
  // --all also takes unused cache that is not dangling; --force answers Docker's own prompt.
  "docker builder prune --all --force 2>&1 | tail -n 3",
  "",
].join("\n");

/** What Docker says it freed: "Total: 1.2GB" from buildx, "Total reclaimed space: 1.2GB" without it. */
export function reclaimedSize(output: string): string | null {
  return /^Total(?: reclaimed space)?:\s*(\d+(?:\.\d+)?\s?[kKMGTP]?i?B)\s*$/m.exec(output)?.[1] ?? null;
}

export async function clearBuildCache(userId: string, serverId: string): Promise<{ freed: string | null }> {
  const server = await getServerForUser(userId, serverId);
  const meta = { server: server.nestUsername };
  const failed = () => audit(userId, "server.build_cache_clear_failed", server.id, meta);

  let started = false;
  let result: { code: number; stdout: string };
  try {
    result = await withServerSession(server, (session) => {
      started = true;
      return session.script(CLEAR_BUILD_CACHE_SCRIPT, { timeoutMs: TIMEOUT_MS });
    });
  } catch (err) {
    if (!(err instanceof SshError)) throw err;
    // A connection lost partway may have removed some cache already, so it still goes on record.
    if (started) await failed();
    throw new HttpError(err.kind === "timeout" ? 504 : 502, err.message.replace(/\.$/, ""), "upstream");
  }

  if (result.code === NO_DOCKER) {
    throw new HttpError(409, "Docker is not installed on this server.", "docker_missing");
  }
  if (result.code === DOCKER_UNREACHABLE) {
    throw new HttpError(409, "Docker is not running on this server, or this account cannot use it.", "docker_unavailable");
  }
  if (result.code !== 0) {
    await failed();
    const reason = result.stdout.trim().split("\n").pop()?.slice(0, 200);
    throw new HttpError(502, `Docker could not clear the build cache${reason ? `: ${reason}` : "."}`, "upstream");
  }

  const freed = reclaimedSize(result.stdout);
  await audit(userId, "server.build_cache_clear", server.id, freed ? { ...meta, freed } : meta);
  return { freed };
}
