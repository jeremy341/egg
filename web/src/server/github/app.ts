import { createPrivateKey, createHmac, randomBytes } from "node:crypto";
import { importPKCS8, SignJWT } from "jose";
import { config } from "@/server/config";
import { safeEqual } from "@/server/crypto";
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "@/server/db";

const API = "https://api.github.com";

/** Long enough for a slow GitHub, short enough that a hung connection does not hold a request or a job. */
export const GITHUB_TIMEOUT_MS = 10_000;

type FetchLike = typeof fetch;

export class GithubError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
    this.name = "GithubError";
  }
}

export function headers(token: string, extra: Record<string, string> = {}) {
  return {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "egg",
    authorization: `Bearer ${token}`,
    ...extra,
  };
}

/** A short-lived JWT that identifies the App itself (RS256, 9 minutes). */
export async function appJwt(now = Math.floor(Date.now() / 1000)): Promise<string> {
  const c = config();
  if (!c.GITHUB_APP_ID || !c.GITHUB_APP_PRIVATE_KEY) {
    throw new GithubError("The GitHub App is not configured.");
  }
  // GitHub issues PKCS#1 keys; jose wants PKCS#8.
  const pkcs8 = createPrivateKey(c.GITHUB_APP_PRIVATE_KEY).export({
    type: "pkcs8",
    format: "pem",
  }) as string;
  const key = await importPKCS8(pkcs8, "RS256");
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(c.GITHUB_APP_ID)
    .setIssuedAt(now - 30)
    .setExpirationTime(now + 9 * 60)
    .sign(key);
}

const tokenCache = new Map<number, { token: string; expiresAt: number }>();

/** An installation access token, cached until a minute before it expires. */
/** A GitHub request that is given up on after GITHUB_TIMEOUT_MS. */
export async function githubFetch(fetchImpl: FetchLike, url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") throw new GithubError("GitHub did not answer in time.");
    throw error;
  }
}

export async function installationToken(
  installationId: number,
  fetchImpl: FetchLike = fetch
): Promise<string> {
  const hit = tokenCache.get(installationId);
  if (hit && hit.expiresAt - 60_000 > Date.now()) return hit.token;

  const res = await githubFetch(fetchImpl, `${API}/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: headers(await appJwt()),
  });
  if (!res.ok) {
    throw new GithubError(
      res.status === 404
        ? "The GitHub App is no longer installed on that account."
        : `GitHub refused to issue an access token (${res.status}).`,
      res.status
    );
  }
  const body = (await res.json()) as { token: string; expires_at: string };
  tokenCache.set(installationId, {
    token: body.token,
    expiresAt: new Date(body.expires_at).getTime(),
  });
  return body.token;
}

export type RepoSummary = {
  id: number;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  pushedAt: string | null;
  cloneUrl: string;
};

/** `truncated` is set when the installation has more repositories than the pages read here. */
export type RepoList = RepoSummary[] & { truncated?: boolean };

export async function listInstallationRepos(
  installationId: number,
  fetchImpl: FetchLike = fetch
): Promise<RepoList> {
  const token = await installationToken(installationId, fetchImpl);
  const out: RepoSummary[] = [];
  let more = false;
  for (let page = 1; page <= 5; page++) {
    const res = await githubFetch(fetchImpl, `${API}/installation/repositories?per_page=100&page=${page}`, {
      headers: headers(token),
    });
    if (!res.ok) throw new GithubError(`Could not list repositories (${res.status}).`, res.status);
    const body = (await res.json()) as {
      repositories: {
        id: number;
        full_name: string;
        private: boolean;
        default_branch: string;
        pushed_at: string | null;
        clone_url: string;
      }[];
    };
    for (const r of body.repositories) {
      out.push({
        id: r.id,
        fullName: r.full_name,
        private: r.private,
        defaultBranch: r.default_branch,
        pushedAt: r.pushed_at,
        cloneUrl: r.clone_url,
      });
    }
    more = /rel="next"/.test(res.headers?.get("link") ?? "");
    if (body.repositories.length < 100) break;
  }
  const sorted: RepoList = out.sort((a, b) => (b.pushedAt ?? "").localeCompare(a.pushedAt ?? ""));
  if (more) sorted.truncated = true;
  return sorted;
}

/** Read the default branch of a public or installation-accessible repository. */
export async function getGithubRepositoryDefaultBranch(
  installationId: number | null,
  repoFullName: string,
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  const [owner, name] = repoFullName.split("/");
  const token = installationId ? await installationToken(installationId, fetchImpl) : null;
  const requestHeaders = token
    ? headers(token)
    : { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "egg" };
  let response: Response;
  try {
    response = await fetchImpl(`${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, {
      headers: requestHeaders,
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new GithubError("Could not read the repository from GitHub.");
  }
  if (response.status === 404) throw new GithubError("The repository was not found.", 404);
  if (response.status === 403) throw new GithubError("GitHub denied access to the repository.", 403);
  if (!response.ok) throw new GithubError(`Could not read the repository (${response.status}).`, response.status);

  let repository: { full_name?: unknown; default_branch?: unknown };
  try {
    repository = (await response.json()) as { full_name?: unknown; default_branch?: unknown };
  } catch {
    throw new GithubError("GitHub returned invalid repository metadata.");
  }
  if (
    typeof repository.full_name !== "string" ||
    repository.full_name.toLowerCase() !== repoFullName.toLowerCase() ||
    typeof repository.default_branch !== "string" ||
    repository.default_branch.length === 0
  ) {
    throw new GithubError("GitHub returned invalid repository metadata.", 404);
  }
  return repository.default_branch;
}

/** Resolve a public or installation-accessible repository and branch before saving them to a project. */
export async function verifyGithubRepositoryBranch(
  installationId: number | null,
  repoFullName: string,
  branch: string,
  fetchImpl: FetchLike = fetch,
): Promise<{ fullName: string; cloneUrl: string }> {
  const [owner, name] = repoFullName.split("/");
  const token = installationId ? await installationToken(installationId, fetchImpl) : null;
  const requestHeaders = token
    ? headers(token)
    : { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "egg" };
  const request = async (path: string, operation: string) => {
    let response: Response;
    try {
      response = await fetchImpl(`${API}${path}`, {
        headers: requestHeaders,
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new GithubError(`Could not ${operation}.`);
    }
    if (response.status === 404) throw new GithubError("The repository or branch was not found.", 404);
    if (response.status === 403) throw new GithubError("GitHub denied access to the repository.", 403);
    if (!response.ok) throw new GithubError(`Could not ${operation} (${response.status}).`, response.status);
    return response;
  };

  const repositoryResponse = await request(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
    "read the repository from GitHub",
  );
  let repository: { full_name?: unknown };
  try {
    repository = (await repositoryResponse.json()) as { full_name?: unknown };
  } catch {
    throw new GithubError("GitHub returned an invalid repository response.");
  }
  if (
    typeof repository.full_name !== "string" ||
    repository.full_name.toLowerCase() !== repoFullName.toLowerCase()
  ) {
    throw new GithubError("GitHub returned a different repository.", 404);
  }

  await request(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/branches/${encodeURIComponent(branch)}`,
    "verify the branch on GitHub",
  );
  return {
    fullName: repository.full_name,
    cloneUrl: `https://github.com/${repository.full_name}.git`,
  };
}

// ------------------------------------------------------------ user linking

export function githubAuthorizeUrl(): { url: string; state: string } {
  const c = config();
  if (!c.GITHUB_APP_CLIENT_ID) throw new GithubError("The GitHub App is not configured.");
  const state = randomBytes(24).toString("base64url");
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", c.GITHUB_APP_CLIENT_ID);
  url.searchParams.set("redirect_uri", `${c.APP_URL.replace(/\/$/, "")}/api/github/callback`);
  url.searchParams.set("state", state);
  return { url: url.toString(), state };
}

export type LinkableInstallation = {
  id: number;
  login: string;
  type: string;
  githubUserId: number;
  githubLogin: string;
  /** The App is installed on the user's own GitHub account, not an organization or someone else's. */
  ownAccount: boolean;
};

/**
 * Exchange the OAuth code for a user token, then list the installations that
 * user can access, and who they are. The user token is used once and never stored.
 */
export async function installationsForCode(
  code: string,
  fetchImpl: FetchLike = fetch
): Promise<LinkableInstallation[]> {
  const c = config();
  if (!c.GITHUB_APP_CLIENT_ID || !c.GITHUB_APP_CLIENT_SECRET) {
    throw new GithubError("The GitHub App is not configured.");
  }
  const tokenRes = await githubFetch(fetchImpl, "https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": "egg" },
    body: JSON.stringify({
      client_id: c.GITHUB_APP_CLIENT_ID,
      client_secret: c.GITHUB_APP_CLIENT_SECRET,
      code,
      redirect_uri: `${c.APP_URL.replace(/\/$/, "")}/api/github/callback`,
    }),
  });
  const token = (await tokenRes.json()) as { access_token?: string; error?: string };
  if (!tokenRes.ok || !token.access_token) {
    throw new GithubError(`GitHub did not accept the authorization (${token.error ?? tokenRes.status}).`);
  }
  const who = await githubFetch(fetchImpl, `${API}/user`, { headers: headers(token.access_token) });
  if (!who.ok) throw new GithubError(`Could not read your GitHub account (${who.status}).`, who.status);
  const me = (await who.json()) as { id?: number; login?: string };
  const { id: githubUserId, login: githubLogin } = me;
  if (!githubUserId || !githubLogin) throw new GithubError("GitHub did not say which account authorized Egg.");
  const res = await githubFetch(fetchImpl, `${API}/user/installations?per_page=100`, {
    headers: headers(token.access_token),
  });
  if (!res.ok) throw new GithubError(`Could not read your installations (${res.status}).`, res.status);
  const body = (await res.json()) as {
    installations: { id: number; account: { id?: number; login: string; type: string } | null; app_id: number }[];
  };
  const appId = Number(c.GITHUB_APP_ID);
  return body.installations
    .filter((i) => !appId || i.app_id === appId)
    .map((i) => ({
      id: i.id,
      login: i.account?.login ?? "unknown",
      type: i.account?.type ?? "User",
      githubUserId,
      githubLogin,
      ownAccount: i.account?.type === "User" && i.account.id === githubUserId,
    }));
}

export async function saveInstallations(userId: string, installs: LinkableInstallation[]) {
  const db = await getDb();
  // Each user has their own link: what it opens depends on their GitHub account, not on who linked first.
  for (const i of installs) {
    const link = {
      accountLogin: i.login,
      accountType: i.type,
      githubUserId: i.githubUserId,
      githubLogin: i.githubLogin,
      ownAccount: i.ownAccount,
    };
    await db
      .insert(schema.githubInstallations)
      .values({ id: i.id, userId, ...link, createdAt: new Date() })
      .onConflictDoUpdate({ target: [schema.githubInstallations.id, schema.githubInstallations.userId], set: link });
  }
}

export async function userInstallations(userId: string) {
  const db = await getDb();
  return db
    .select()
    .from(schema.githubInstallations)
    .where(eq(schema.githubInstallations.userId, userId));
}

/** Confirm a user owns an installation before letting them use it. */
export async function assertInstallationOwned(userId: string, installationId: number) {
  const db = await getDb();
  const row = await db
    .select()
    .from(schema.githubInstallations)
    .where(
      and(
        eq(schema.githubInstallations.id, installationId),
        eq(schema.githubInstallations.userId, userId)
      )
    )
    .get();
  if (!row) throw new GithubError("That GitHub installation is not linked to your account.", 403);
  return row;
}

// ------------------------------------------------------------ webhooks

/** Constant-time check of GitHub's `X-Hub-Signature-256` header. */
export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: string
): boolean {
  if (!signatureHeader?.startsWith("sha256=")) return false;
  const expected =
    "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex");
  return safeEqual(expected, signatureHeader);
}

export function clearTokenCacheForTests() {
  tokenCache.clear();
}
