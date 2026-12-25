import { mkdtempSync, rmSync, statSync } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import {
  assertGitSha,
  BuildError,
  CLONE_WATCH_MS,
  gitEnvironment,
  MAX_ARCHIVE_BYTES,
  MAX_CLONE_BYTES,
  MIN_FREE_BYTES,
  runBuildProcess,
  watchCloneSize,
} from "@/server/deploy/build";
import { resolvePublicHost, type ProviderResolver } from "./api";
import { validateGitVersion } from "./generic";

/** Git over HTTPS with a project's provider credential, for source and submodules. */

export type GitRunner = typeof runBuildProcess;
/** A token and the only origin it may be sent to. */
export type GitCredential = Readonly<{ origin: string; username: string; password: string }>;

/** The user name each host expects beside a token used as the Git password. */
const GIT_USERNAMES = { github: "x-access-token", gitlab: "oauth2", forgejo: "oauth2", codeberg: "oauth2", bitbucket: "x-token-auth" } as const;

export function providerGitCredential(provider: keyof typeof GIT_USERNAMES, origin: string, token: string): GitCredential {
  return { origin: new URL(origin).origin, username: GIT_USERNAMES[provider], password: token };
}

const basicAuth = (credential: GitCredential) => Buffer.from(`${credential.username}:${credential.password}`).toString("base64");
/** Every form of the credential that must never reach a log. */
export const gitSecrets = (credential: GitCredential | null) => (credential ? [credential.password, basicAuth(credential)] : []);

async function lookup(host: string, resolver?: ProviderResolver): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const addresses = await Promise.race([
    resolvePublicHost(host, resolver),
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Git host lookup timed out")), 10_000); }),
  ]).finally(() => clearTimeout(timer));
  return addresses[0];
}

/**
 * The environment for Git commands that talk to the host of `url`: no inherited configuration,
 * proxies, helpers or redirects. The token travels as a header scoped to its own origin, never
 * in a URL or an argument. `pin` also requires a public address and connects only to it.
 */
export async function remoteGitEnvironment(
  url: string,
  credential: GitCredential | null,
  options: { pin: boolean; resolve?: ProviderResolver }
): Promise<NodeJS.ProcessEnv> {
  const target = new URL(url);
  if (target.protocol !== "https:" || target.username || target.password) throw new BuildError("Only plain https repository URLs are supported.");
  const settings: [string, string][] = [
    // A redirect would carry the header to wherever the server points.
    ["http.followRedirects", "false"],
    ["http.proxy", ""],
    ["http.sslVerify", "true"],
    ["credential.helper", ""],
    ["core.autocrlf", "false"],
    ["core.quotePath", "false"],
  ];
  if (options.pin) {
    const address = await lookup(target.hostname, options.resolve);
    settings.push(["http.curloptResolve", `${target.hostname}:${target.port || "443"}:${isIP(address) === 6 ? `[${address}]` : address}`]);
  }
  if (credential && credential.origin === target.origin) {
    settings.push([`http.${target.origin}/.extraheader`, `AUTHORIZATION: basic ${basicAuth(credential)}`]);
  }
  const env = gitEnvironment(null);
  env.GIT_ALLOW_PROTOCOL = "https";
  env.GIT_CONFIG_COUNT = String(settings.length);
  settings.forEach(([key, value], i) => { env[`GIT_CONFIG_KEY_${i}`] = key; env[`GIT_CONFIG_VALUE_${i}`] = value; });
  return env;
}

/** Address pinning is silently ignored by older Git, so it is refused instead. */
export async function requirePinningGit(run: GitRunner, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  const output: string[] = [];
  if (await run("git", ["--version"], { env, signal, timeoutMs: 30_000, onLine: (line) => output.push(line) }) !== 0) throw new BuildError("Could not check Git version.");
  try { validateGitVersion(output[0] ?? ""); }
  catch { throw new BuildError("Fetching from this Git server needs Git 2.37 or newer on the Egg machine."); }
}

export type GitCall = { run: GitRunner; env: NodeJS.ProcessEnv; signal?: AbortSignal };

/** Run Git and fail with its last lines. Callers mask those before showing them. */
export async function runGit({ run, env, signal }: GitCall, args: string[], failure: string): Promise<string[]> {
  const output: string[] = [];
  const code = await run("git", args, { env, signal, timeoutMs: 3 * 60_000, onLine: (line) => output.push(line) });
  if (code !== 0) throw new GitFailure(failure, output.slice(-3));
  return output;
}

export class GitFailure extends BuildError {
  constructor(message: string, readonly output: string[]) { super(message); }
}

/** Create a bare repository at `repoDir` holding `sha` from `url`. `treesOnly` leaves out file contents. */
export async function fetchCommit(call: GitCall, options: { repoDir: string; url: string; sha: string; treesOnly?: boolean }): Promise<void> {
  const sha = assertGitSha(options.sha);
  const inRepo = ["--git-dir", options.repoDir];
  const filter = options.treesOnly ? ["--filter=blob:none"] : [];
  const failure = "Could not fetch the commit.";
  await runGit(call, ["init", "--bare", "--quiet", options.repoDir], failure);
  await runGit(call, [...inRepo, "remote", "add", "origin", options.url], failure);
  const fetch = [...inRepo, "fetch", "--quiet", "--no-recurse-submodules", ...filter];
  try {
    await runGit(call, [...fetch, "--no-tags", "--depth", "1", "origin", sha], failure);
  } catch (error) {
    if (!(error instanceof GitFailure)) throw error;
    // A server that will not hand out a commit by its hash: take every branch and tag instead.
    await runGit(call, [...fetch, "origin", "+refs/heads/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*"], failure);
  }
  await runGit(call, [...inRepo, "cat-file", "-e", `${sha}^{commit}`], "The repository no longer has that commit.");
}

/** A .tar.gz of one commit, for a host with no archive API. Laid out like a provider archive: one top folder. */
export async function downloadGitArchive(options: {
  url: string;
  sha: string;
  destination: string;
  credential: GitCredential | null;
  resolve?: ProviderResolver;
  signal?: AbortSignal;
  run?: GitRunner;
}): Promise<void> {
  const run = options.run ?? runBuildProcess;
  const sha = assertGitSha(options.sha);
  const env = await remoteGitEnvironment(options.url, options.credential, { pin: true, resolve: options.resolve });
  const folder = path.dirname(options.destination);
  let oversize: BuildError | null = null;
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  await requirePinningGit(run, env, signal);
  const temp = mkdtempSync(path.join(folder, "fetch-"));
  const watcher = watchCloneSize(folder, { maxBytes: MAX_CLONE_BYTES, minFreeBytes: MIN_FREE_BYTES, intervalMs: CLONE_WATCH_MS }, (error) => {
    oversize = error;
    controller.abort();
  });
  try {
    const repoDir = path.join(temp, "repo.git");
    await fetchCommit({ run, env, signal }, { repoDir, url: options.url, sha });
    await runGit({ run, env, signal }, ["--git-dir", repoDir, "archive", "--format=tar.gz", "--prefix=source/", `--output=${options.destination}`, sha], "Could not package the repository.");
    if (statSync(options.destination).size > MAX_ARCHIVE_BYTES) throw new BuildError("The repository is too large to deploy.");
  } catch (error) {
    rmSync(options.destination, { force: true });
    if (oversize) throw oversize;
    if (error instanceof GitFailure) throw new BuildError(`Could not fetch the repository from ${new URL(options.url).host}. Check that this project's Git connection can still read it.`);
    throw error;
  } finally {
    watcher.stop();
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  }
}
