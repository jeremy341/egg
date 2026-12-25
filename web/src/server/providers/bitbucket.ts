import { assertCommitStatus, createProviderRequester, type ProviderResolver, type ProviderTransport } from "./api";

/**
 * Bitbucket Cloud's REST API. It differs from the other hosts in three ways: the API lives on
 * its own host, repositories are listed one workspace at a time, and there is no source archive
 * endpoint, so source is fetched with Git (see `git-fetch.ts`).
 */

export const BITBUCKET_ORIGIN = "https://bitbucket.org";
const API_HOST = "api.bitbucket.org";
/** Ceiling on requests for one repository listing, across every workspace and page. */
const MAX_LIST_REQUESTS = 40;
const MAX_TREE_PAGES = 30;
/** Levels of folders read for detection: enough for a root folder three deep plus its contents. */
const TREE_DEPTH = 6;
const WORKSPACE = /^[A-Za-z0-9_-]{1,100}$/;
const SLUG = /^[A-Za-z0-9_.-]{1,100}$/;

export type BitbucketRepository = { id: string; fullName: string; private: boolean; defaultBranch: string; pushedAt: string | null; cloneUrl: string };
type Options = { instance: string; token?: string; scope?: string; resolve?: ProviderResolver; transport?: ProviderTransport; timeoutMs?: number };

function fail(): never { throw new Error("Invalid provider API response or request"); }
function object(v: unknown): Record<string, unknown> { if (!v || typeof v !== "object" || Array.isArray(v)) return fail(); return v as Record<string, unknown>; }
function list(v: unknown): unknown[] { if (!Array.isArray(v) || v.length > 1000) return fail(); return v; }
function string(v: unknown): string { if (typeof v !== "string" || !v) return fail(); return v; }
function validPath(value: string): boolean { return value.length > 0 && value.length <= 1024 && !/[\u0000-\u001f\u007f\\]/.test(value) && value.split("/").every((p) => !!p && p !== "." && p !== ".."); }
function validRepo(repo: string): boolean {
  const [workspace, slug, ...rest] = repo.split("/");
  return !rest.length && WORKSPACE.test(workspace) && SLUG.test(slug ?? "") && slug !== "." && slug !== "..";
}
/** A workspace ID, or workspace/repository for a token that only reaches one repository. */
export function isBitbucketScope(value: string): boolean {
  return WORKSPACE.test(value) || validRepo(value);
}
function repoPath(repo: string): string {
  if (!validRepo(repo)) return fail();
  return `/2.0/repositories/${repo}`;
}

function summary(value: unknown): BitbucketRepository {
  const data = object(value);
  const fullName = string(data.full_name);
  if (!validRepo(fullName) || typeof data.is_private !== "boolean") return fail();
  return {
    id: string(data.uuid),
    fullName,
    private: data.is_private,
    defaultBranch: string(object(data.mainbranch).name),
    pushedAt: typeof data.updated_on === "string" ? data.updated_on : null,
    // Built here: the clone link in the response carries the account name.
    cloneUrl: `${BITBUCKET_ORIGIN}/${fullName}.git`,
  };
}

/** A `next` link is followed only when it stays on the endpoint it came from. */
function nextPath(next: unknown, expected: string): string | null {
  if (next === undefined || next === null) return null;
  let url: URL;
  try { url = new URL(string(next)); } catch { return fail(); }
  if (url.protocol !== "https:" || url.host !== API_HOST || url.username || url.password || !url.pathname.startsWith(expected)) return fail();
  return url.pathname + url.search;
}

export function createBitbucketApi(options: Options) {
  let instance: URL;
  try { instance = new URL(options.instance); } catch { return fail(); }
  if (instance.origin !== BITBUCKET_ORIGIN || instance.pathname !== "/" || instance.username || instance.password || instance.search || instance.hash) return fail();
  if (options.scope !== undefined && !isBitbucketScope(options.scope)) return fail();
  const headers: Record<string, string> = { accept: "application/json", ...(options.token ? { authorization: `Bearer ${options.token}` } : {}) };
  const { get, fetchJson, post } = createProviderRequester({ host: API_HOST, port: 443, headers, resolve: options.resolve, transport: options.transport, timeoutMs: options.timeoutMs });

  async function getRepository(repo: string): Promise<BitbucketRepository> {
    const result = summary(await fetchJson(repoPath(repo)));
    if (result.fullName !== repo) return fail();
    return result;
  }

  async function branchCommit(repo: string, ref: string): Promise<string> {
    if (!validPath(ref) || ref.length > 255) return fail();
    // A filter rather than a path segment, so a branch name with slashes stays unambiguous.
    const filter = encodeURIComponent(`name="${ref.replace(/"/g, '\\"')}"`);
    const page = object(await fetchJson(`${repoPath(repo)}/refs/branches?q=${filter}&pagelen=10`));
    const branch = list(page.values).map(object).find((entry) => entry.name === ref);
    const sha = string(object(branch?.target).hash);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha)) return fail();
    return sha.toLowerCase();
  }

  // Detection reads several files of one branch; resolve its name once. `branchCommit` itself is never cached.
  const readRefs = new Map<string, Promise<string>>();
  function readSha(repo: string, ref: string): Promise<string> {
    const key = `${repo}\n${ref}`;
    let sha = readRefs.get(key);
    if (!sha) readRefs.set(key, sha = branchCommit(repo, ref));
    return sha;
  }

  return {
    getRepository,
    branchCommit,
    async writeCommitStatus(repo: string, sha: string, state: "pending" | "success" | "failure", targetUrl: string): Promise<void> {
      assertCommitStatus(sha, state, targetUrl);
      const bitbucketState = state === "pending" ? "INPROGRESS" : state === "success" ? "SUCCESSFUL" : "FAILED";
      await post(`${repoPath(repo)}/commit/${sha.toLowerCase()}/statuses/build`, JSON.stringify({ key: "egg-deploy", name: "Egg deploy", state: bitbucketState, url: targetUrl }));
    },
    /** Every repository the token reaches, in one page. */
    async listRepositories(page = 1): Promise<{ repositories: BitbucketRepository[]; nextPage: number | null }> {
      if (page !== 1) return fail();
      if (options.scope?.includes("/")) return { repositories: [await getRepository(options.scope)], nextPage: null };
      // Past the ceiling the list is cut short; any repository can still be imported by its URL.
      let requests = 0;
      const request = async (path: string) => {
        requests++;
        return object(await fetchJson(path));
      };
      const workspaces: string[] = options.scope ? [options.scope] : [];
      let next: string | null = options.scope ? null : "/2.0/user/workspaces?pagelen=100";
      while (next && requests < MAX_LIST_REQUESTS) {
        const payload: Record<string, unknown> = await request(next);
        for (const entry of list(payload.values)) {
          const slug = string(object(object(entry).workspace).slug);
          if (!WORKSPACE.test(slug)) return fail();
          workspaces.push(slug);
        }
        next = nextPath(payload.next, "/2.0/user/workspaces");
      }
      const repositories: BitbucketRepository[] = [];
      for (const workspace of workspaces) {
        for (let number = 1; requests < MAX_LIST_REQUESTS; number++) {
          const payload = await request(`/2.0/repositories/${workspace}?pagelen=100&page=${number}&sort=-updated_on`);
          // An empty repository has no main branch and nothing to deploy; Mercurial leftovers cannot be cloned.
          repositories.push(...list(payload.values).map(object).filter((entry) => entry.mainbranch && entry.scm !== "hg").map(summary));
          if (!payload.next) break;
        }
      }
      return { repositories, nextPage: null };
    },
    async readTree(repo: string, ref: string): Promise<{ paths: string[]; truncated: boolean }> {
      const source = `${repoPath(repo)}/src/`;
      let next: string | null = `${source}${await readSha(repo, ref)}/?max_depth=${TREE_DEPTH}&pagelen=100`;
      const paths: string[] = [];
      for (let number = 0; next && number < MAX_TREE_PAGES; number++) {
        const payload: Record<string, unknown> = object(JSON.parse((await get(next, 10_000_000)).toString("utf8")));
        for (const entry of list(payload.values).map(object)) if (entry.type === "commit_file") paths.push(string(entry.path));
        next = nextPath(payload.next, source);
      }
      return { paths, truncated: next !== null };
    },
    async readFile(repo: string, ref: string, path: string): Promise<string> {
      if (!validPath(path)) return fail();
      const file = `${repoPath(repo)}/src/${await readSha(repo, ref)}/${path.split("/").map(encodeURIComponent).join("/")}`;
      return (await get(file, 200_000)).toString("utf8");
    },
  };
}
