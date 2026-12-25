import { assertInstallationOwned, GithubError, headers, installationToken, type RepoSummary } from "@/server/github/app";

/**
 * An installation token opens every repository the App was given, while GitHub lists an installation for anyone who
 * can read just one of them. So each use of the token for a user is held to what that user's GitHub account can do.
 */

type FetchLike = typeof fetch;
type Link = Awaited<ReturnType<typeof assertInstallationOwned>>;
export type RepoLevel = "read" | "write" | "admin";

const RANK: Record<string, number> = { read: 1, write: 2, admin: 3 };
const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;
const LIST_CACHE_MS = 60_000;
const LIST_CONCURRENCY = 8;
const listCache = new Map<string, { at: number; allowed: boolean }>();

export const RECONNECT_GITHUB = "Connect GitHub again so Egg can check which repositories your account can access.";
const DENIED = "Your GitHub account does not have the access this needs on that repository. If you changed your GitHub username, connect GitHub again.";

/** Whether Egg knows which GitHub account made this link. Links made before it recorded that must be made again. */
export const isVerifiedLink = (link: Link) => link.ownAccount || (link.githubUserId !== null && link.githubLogin !== null);

async function linkAllows(link: Link, repoFullName: string, level: RepoLevel, fetchImpl: FetchLike): Promise<boolean> {
  // The App is installed on the user's own account, so every repository it opens is theirs.
  if (link.ownAccount) return true;
  if (link.githubUserId === null || link.githubLogin === null) throw new GithubError(RECONNECT_GITHUB, 403);
  const [owner, name, ...rest] = repoFullName.split("/");
  if (rest.length > 0 || !SEGMENT.test(owner ?? "") || !SEGMENT.test(name ?? "")) return false;
  const token = await installationToken(link.id, fetchImpl);
  let res: Response;
  try {
    res = await fetchImpl(
      `https://api.github.com/repos/${owner}/${name}/collaborators/${encodeURIComponent(link.githubLogin)}/permission`,
      { headers: headers(token), signal: AbortSignal.timeout(5000) }
    );
  } catch {
    throw new GithubError("GitHub could not be reached to check your access. Try again.", 502);
  }
  if (res.status === 404) return false;
  // A spent rate limit answers 403 too, and says nothing about access.
  if (res.status === 403 && res.headers?.get("x-ratelimit-remaining") !== "0") return false;
  if (!res.ok) throw new GithubError(`GitHub could not confirm your access (${res.status}). Try again.`, 502);
  const body = (await res.json()) as { permission?: string; user?: { id?: number } | null };
  // The id, not the name: a freed username can be taken by someone else.
  return body.user?.id === link.githubUserId && (RANK[body.permission ?? ""] ?? 0) >= RANK[level];
}

/** Refuse unless the user linked this installation and their own GitHub account has `level` on the repository. */
export async function assertRepoAccess(
  userId: string,
  installationId: number,
  repoFullName: string,
  level: RepoLevel = "read",
  fetchImpl: FetchLike = fetch
): Promise<void> {
  const link = await assertInstallationOwned(userId, installationId);
  if (!(await linkAllows(link, repoFullName, level, fetchImpl))) throw new GithubError(DENIED, 403);
}

/** The installation's repositories that the user who linked it can access themselves. */
export async function accessibleRepos(link: Link, repos: RepoSummary[], fetchImpl: FetchLike = fetch): Promise<RepoSummary[]> {
  if (link.ownAccount) return repos;
  if (!isVerifiedLink(link)) throw new GithubError(RECONNECT_GITHUB, 403);
  const allowed = new Array<boolean>(repos.length).fill(false);
  let next = 0;
  const worker = async () => {
    while (next < repos.length) {
      const i = next++;
      const repo = repos[i];
      // Anyone can read a public repository.
      if (!repo.private) {
        allowed[i] = true;
        continue;
      }
      const key = `${link.id}:${link.githubUserId}:${repo.fullName.toLowerCase()}`;
      let hit = listCache.get(key);
      if (!hit || Date.now() - hit.at >= LIST_CACHE_MS) {
        hit = { at: Date.now(), allowed: await linkAllows(link, repo.fullName, "read", fetchImpl) };
        if (listCache.size >= 5000) listCache.clear();
        listCache.set(key, hit);
      }
      allowed[i] = hit.allowed;
    }
  };
  await Promise.all(Array.from({ length: Math.min(LIST_CONCURRENCY, repos.length) }, worker));
  return repos.filter((_, i) => allowed[i]);
}
