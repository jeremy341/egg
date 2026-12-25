import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, type Stats } from "node:fs";
import path from "node:path";
import {
  BuildError,
  CLONE_WATCH_MS,
  directorySizeAsync,
  MAX_CLONE_BYTES,
  MIN_FREE_BYTES,
  runBuildProcess,
  watchCloneSize,
  type BuildRequest,
  type LogFn,
} from "@/server/deploy/build";
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/server/db";
import { assertRepoAccess } from "@/server/github/access";
import { GithubError } from "@/server/github/app";
import { maskSecrets, secretNeedles } from "@/server/deploy/redact";
import type { ProviderResolver } from "./api";
import {
  fetchCommit,
  GitFailure,
  gitSecrets,
  providerGitCredential,
  remoteGitEnvironment,
  requirePinningGit,
  runGit,
  type GitCall,
  type GitCredential,
  type GitRunner,
} from "./git-fetch";

/**
 * Git submodules of a deployment. Only submodules on the repository's own host are fetched, each
 * at the commit its parent pins, with the project's credential. `git submodule` is not used:
 * every address is resolved and checked here before Git sees it.
 */

export const MAX_SUBMODULES = 50;
const MAX_DEPTH = 5;
const MAX_GITMODULES_BYTES = 256 * 1024;
const SUBMODULES_TIMEOUT_MS = 10 * 60_000;

export type SubmoduleOptions = {
  /** The repository's files. */
  sourceDir: string;
  /** The deployment's own folder, for temporary repositories. */
  workDir: string;
  /** The project folder: only submodules that can reach the release are fetched. */
  rootDir: string;
  /** The repository's https clone URL. Relative submodule addresses start from it. */
  repoUrl: string;
  /** Set when `sourceDir` is an unpacked archive with no Git data of its own. */
  commit?: string | null;
  credential: GitCredential | null;
  /** A connection exists but the project has not turned private submodules on; the build log says so. */
  signInOff?: boolean;
  /** Hosted providers all serve `<path>.git`, and some answer the bare path with a redirect, which is refused. */
  appendGitSuffix: boolean;
  /** Require a public address for the host and connect only to it. */
  pinHost: boolean;
  log: LogFn;
  signal?: AbortSignal;
  /** When set, a submodule is only fetched with the credential if this allows its address. */
  mayFetch?: (url: string) => Promise<boolean>;
  resolve?: ProviderResolver;
  run?: GitRunner;
};

type Module = { url?: string; update?: string };
/** One repository being filled in. `gitDir` is asked for only if something there is to be fetched. */
type Level = { folder: string; gitDir: () => Promise<string | null>; commit: string; url: URL; root: string; prefix: string; depth: number };

const folderPath = (value: string) => {
  const normalized = path.posix.normalize(value.replace(/\\/g, "/") || ".").replace(/^\/+|\/+$/g, "");
  return normalized === "." ? "" : normalized;
};
const safeRelative = (value: string) =>
  value.length <= 1024 && !/[\u0000-\u001f\u007f\\"]/.test(value) &&
  value.split("/").every((part) => part !== "" && part !== "." && part !== ".." && !/^(?:\.git|git~1)$/i.test(part));

function statOrNull(file: string): Stats | null {
  try { return lstatSync(file); } catch { return null; }
}

/** The address to fetch a submodule from, or null when it is not on the repository's host. */
export function sameHostUrl(address: string, parent: URL, repository: URL, appendGitSuffix: boolean): string | null {
  if (!address || address.length > 2048 || /[\u0000-\u0020\u007f\\]/.test(address)) return null;
  // `git@host:path`, the form most .gitmodules files use for private repositories.
  const scp = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):(?!\/\/)(.+)$/.exec(address);
  let target: URL;
  try {
    if (address.startsWith("./") || address.startsWith("../")) target = new URL(address, parent.href.replace(/\/?$/, "/"));
    else if (scp) {
      if (scp[1].toLowerCase() !== repository.hostname) return null;
      target = new URL(`${repository.origin}/${scp[2].replace(/^\/+/, "")}`);
    } else {
      target = new URL(address);
      // SSH on the same host is the same repository over HTTPS, where the credential works.
      if (target.protocol === "ssh:") {
        if (target.hostname.toLowerCase() !== repository.hostname) return null;
        target = new URL(`${repository.origin}${target.pathname}`);
      }
    }
  } catch { return null; }
  if (target.protocol !== "https:" || target.origin !== repository.origin) return null;
  const pathname = target.pathname.replace(/\/+$/, "");
  if (!pathname) return null;
  // Rebuilt from the checked parts: no user name, query or fragment from .gitmodules survives.
  return `${repository.origin}${pathname}${appendGitSuffix && !pathname.endsWith(".git") ? ".git" : ""}`;
}

/** The empty folder for a submodule, or null if a link, a file or existing content is in the way. */
function emptyFolder(base: string, relative: string): string | null {
  let current = base;
  // Every part is checked, so a link in the repository cannot redirect the checkout.
  for (const part of relative.split("/")) {
    current = path.join(current, part);
    const stat = statOrNull(current);
    if (!stat) mkdirSync(current);
    else if (!stat.isDirectory()) return null;
  }
  return readdirSync(current).length === 0 ? current : null;
}

async function declaredModules(git: GitCall, folder: string, log: LogFn): Promise<Map<string, Module>> {
  const file = path.join(folder, ".gitmodules");
  const stat = statOrNull(file);
  const modules = new Map<string, Module>();
  if (!stat) return modules;
  if (!stat.isFile() || stat.size > MAX_GITMODULES_BYTES) {
    log("warn", ".gitmodules is not a regular file of a reasonable size, so it was ignored.");
    return modules;
  }
  const byName = new Map<string, Module & { path?: string }>();
  for (const line of await runGit(git, ["config", "--file", file, "--list"], "Could not read .gitmodules.")) {
    const match = /^submodule\.(.+)\.(path|url|update)=(.*)$/.exec(line);
    if (!match) continue;
    const entry = byName.get(match[1]) ?? {};
    entry[match[2] as "path" | "url" | "update"] = match[3];
    byName.set(match[1], entry);
  }
  for (const { path: modulePath, ...module } of byName.values()) if (modulePath) modules.set(modulePath, module);
  return modules;
}

/** A link from a submodule must stay inside the repository, the same rule archives are held to. */
function assertLinksStayInside(folder: string, repositoryRoot: string, name: string): void {
  const pending = [folder];
  while (pending.length) {
    const current = pending.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(full);
      if (!entry.isSymbolicLink()) continue;
      const target = readlinkSync(full);
      let landing: string;
      try { landing = realpathSync(full); } catch { landing = path.resolve(current, target); }
      if (path.isAbsolute(target) || (landing !== repositoryRoot && !landing.startsWith(repositoryRoot + path.sep))) {
        throw new BuildError(`The submodule ${name} has a symbolic link that points outside the repository, so it was refused.`);
      }
    }
  }
}

/** Fill in the submodules of `sourceDir`. Returns how many were fetched. */
export async function fetchSubmodules(options: SubmoduleOptions): Promise<number> {
  if (!statOrNull(path.join(options.sourceDir, ".gitmodules"))) return 0;
  const { credential } = options;
  const needles = secretNeedles(gitSecrets(credential));
  const log: LogFn = (level, message) => options.log(level, maskSecrets(message, needles));
  const run = options.run ?? runBuildProcess;
  if (options.signInOff) log("info", "Private submodules are off for this project, so submodules are fetched without signing in. Turn them on in the project's settings.");

  const repoUrl = new URL(options.repoUrl);
  repoUrl.pathname = repoUrl.pathname.replace(/\/+$/, "");
  if (options.appendGitSuffix && !repoUrl.pathname.endsWith(".git")) repoUrl.pathname += ".git";

  const controller = new AbortController();
  const timeout = AbortSignal.timeout(SUBMODULES_TIMEOUT_MS);
  const signal = AbortSignal.any([controller.signal, timeout, ...(options.signal ? [options.signal] : [])]);
  const env = await remoteGitEnvironment(repoUrl.href, credential, { pin: options.pinHost, resolve: options.resolve });
  const git: GitCall = { run, env, signal };
  if (options.pinHost) await requirePinningGit(run, env, signal);

  const root = realpathSync(options.sourceDir);
  const temp = mkdtempSync(path.join(options.workDir, "submodules-"));
  let oversize: BuildError | null = null;
  const watcher = watchCloneSize(options.workDir, { maxBytes: MAX_CLONE_BYTES, minFreeBytes: MIN_FREE_BYTES, intervalMs: CLONE_WATCH_MS }, (error) => {
    oversize = error;
    controller.abort();
  });
  const fetched: { folder: string; name: string }[] = [];
  let attempted = 0;

  /** The submodules .gitmodules declares here that may be fetched, as path to address. */
  async function wanted(level: Level): Promise<Map<string, string>> {
    const addresses = new Map<string, string>();
    for (const [modulePath, module] of await declaredModules(git, level.folder, log)) {
      const name = `${level.prefix}${modulePath}`;
      // Only the project folder is packed: a submodule that is neither inside it nor around it is not needed.
      if (level.root && modulePath !== level.root && !level.root.startsWith(`${modulePath}/`) && !modulePath.startsWith(`${level.root}/`)) continue;
      if (module.update === "none") continue;
      if (!safeRelative(modulePath)) { log("warn", `Submodule ${name} has a path Egg does not support, so it was not fetched.`); continue; }
      const url = sameHostUrl(module.url ?? "", level.url, repoUrl, options.appendGitSuffix);
      if (url) addresses.set(modulePath, url);
      else log("warn", `Submodule ${name} is not on ${repoUrl.host}, so it was not fetched and its folder is empty.`);
    }
    return addresses;
  }

  async function visit(level: Level): Promise<void> {
    const addresses = await wanted(level);
    if (!addresses.size) return;
    const gitDir = await level.gitDir();
    if (!gitDir) return;
    // The tree, not .gitmodules, says what is a submodule and which commit it is pinned to.
    const tree = await runGit(git, ["--git-dir", gitDir, "ls-tree", "-r", "--full-tree", level.commit], "Could not list the repository's submodules.");
    for (const line of tree) {
      const match = /^160000 commit ([a-f0-9]{40}(?:[a-f0-9]{24})?)\t(.+)$/.exec(line);
      const url = match && addresses.get(match[2]);
      if (!match || !url) continue;
      const [, sha, modulePath] = match;
      const name = `${level.prefix}${modulePath}`;
      if (++attempted > MAX_SUBMODULES || level.depth > MAX_DEPTH) {
        throw new BuildError(`The repository has too many submodules: Egg fetches at most ${MAX_SUBMODULES}, nested ${MAX_DEPTH} deep.`);
      }
      const folder = emptyFolder(level.folder, modulePath);
      if (!folder) { log("warn", `Submodule ${name} was not fetched: something else is already at its path.`); continue; }

      const moduleGit = path.join(temp, `${attempted}.git`);
      if (credential && options.mayFetch && !(await options.mayFetch(url))) {
        throw new BuildError(`Your GitHub account cannot read the repository of the submodule ${name}. Connect GitHub again if you have access to it.`);
      }
      log("info", `Fetching submodule ${name} from ${repoUrl.host}`);
      try {
        await fetchCommit(git, { repoDir: moduleGit, url, sha });
        await runGit(git, ["--git-dir", moduleGit, "--work-tree", folder, "checkout", "--quiet", "--force", sha], "Could not check out the submodule.");
      } catch (error) {
        if (!(error instanceof GitFailure) || signal.aborted) throw error;
        for (const output of error.output) log("warn", output);
        rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
        mkdirSync(folder);
        // With a connection, a release missing code it should have must not replace the running one.
        if (credential) throw new BuildError(`Could not clone the submodule ${name} from ${repoUrl.host}. Check that this project's Git connection can read it.`);
        log("warn", `Submodule ${name} could not be cloned without signing in, so its folder is empty.`);
        continue;
      }
      fetched.push({ folder, name });
      const inside = level.root.startsWith(`${modulePath}/`);
      await visit({ folder, gitDir: async () => moduleGit, commit: sha, url: new URL(url), root: inside ? level.root.slice(modulePath.length + 1) : "", prefix: `${name}/`, depth: level.depth + 1 });
    }
  }

  /** An unpacked archive has no Git data: fetch the commit without file contents to read its pins. */
  async function archiveGitDir(commit: string): Promise<string | null> {
    const gitDir = path.join(temp, "repository.git");
    try {
      await fetchCommit(git, { repoDir: gitDir, url: repoUrl.href, sha: commit, treesOnly: true });
      return gitDir;
    } catch (error) {
      if (!(error instanceof GitFailure) || signal.aborted) throw error;
      for (const output of error.output) log("warn", output);
      if (credential) throw new BuildError(`Could not read the repository's submodule list from ${repoUrl.host}. Check that this project's Git connection can read it.`);
      log("warn", "Could not read the submodule list without signing in, so no submodules were fetched.");
      return null;
    }
  }

  try {
    const { commit } = options;
    await visit({
      folder: root,
      gitDir: commit ? () => archiveGitDir(commit) : async () => path.join(root, ".git"),
      commit: commit || "HEAD",
      url: repoUrl,
      root: folderPath(options.rootDir),
      prefix: "",
      depth: 1,
    });
    // After every checkout, so a link into another submodule resolves.
    for (const { folder, name } of fetched) assertLinksStayInside(folder, root, name);
    if (fetched.length && await directorySizeAsync(options.workDir, MAX_CLONE_BYTES) > MAX_CLONE_BYTES) {
      throw new BuildError("The repository and its submodules are too large to deploy.");
    }
    if (fetched.length) log("info", `Fetched ${fetched.length} submodule${fetched.length === 1 ? "" : "s"}.`);
    return fetched.length;
  } catch (error) {
    if (oversize) throw oversize;
    if (timeout.aborted) throw new BuildError("Fetching the submodules took more than 10 minutes.");
    throw error;
  } finally {
    watcher.stop();
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function ownerCanRead(deploymentId: string, url: string): Promise<boolean> {
  const db = await getDb();
  const owner = await db
    .select({ userId: schema.projects.userId, installationId: schema.projects.installationId })
    .from(schema.deployments)
    .innerJoin(schema.projects, eq(schema.projects.id, schema.deployments.projectId))
    .where(eq(schema.deployments.id, deploymentId))
    .get();
  if (!owner?.installationId) return false;
  const repo = new URL(url).pathname.replace(/^\/+/, "").replace(/\.git$/i, "");
  try {
    await assertRepoAccess(owner.userId, owner.installationId, repo);
    return true;
  } catch (error) {
    if (error instanceof GithubError && error.status === 403) return false;
    throw new BuildError(error instanceof Error ? error.message : "GitHub could not confirm your access to a submodule.");
  }
}

/** Submodules of a GitHub or public Git clone made by `cloneSource`. */
export async function fetchCloneSubmodules(req: BuildRequest, srcDir: string, log: LogFn): Promise<void> {
  const generic = req.source.provider === "generic";
  await fetchSubmodules({
    // A GitHub installation token opens more than the person deploying may read.
    mayFetch: req.source.provider === "github" ? (url) => ownerCanRead(req.deploymentId, url) : undefined,
    sourceDir: srcDir,
    workDir: path.dirname(srcDir),
    rootDir: req.rootDir,
    repoUrl: req.source.cloneUrl,
    credential: !generic && req.source.privateSubmodules && req.source.token ? providerGitCredential("github", req.source.cloneUrl, req.source.token) : null,
    signInOff: !generic && !req.source.privateSubmodules && Boolean(req.source.token),
    // github.com is a fixed host; any other one is checked and pinned.
    appendGitSuffix: !generic,
    pinHost: generic,
    log,
    signal: req.signal,
  });
}
