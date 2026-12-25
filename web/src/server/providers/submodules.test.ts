import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as tar from "tar";
import { afterEach, describe, expect, it } from "vitest";
import { runBuildProcess, type BuildRequest } from "@/server/deploy/build";
import type { ProviderTransport } from "./api";
import { publicProviderClient } from "./connections";
import { providerGitCredential, remoteGitEnvironment, type GitRunner } from "./git-fetch";
import { buildProviderSource } from "./source";
import { fetchSubmodules, sameHostUrl, type SubmoduleOptions } from "./submodules";

const resolve = async () => ["93.184.216.34"];
const SHA = "a".repeat(40);
const TOKEN = "glpat-very-secret-token";
const BASIC = Buffer.from(`oauth2:${TOKEN}`).toString("base64");
const APP = "https://git.example.com/team/app.git";
const credential = providerGitCredential("gitlab", "https://git.example.com", TOKEN);

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
function scratch() {
  const dir = mkdtempSync(path.join(tmpdir(), "egg-submodules-"));
  made.push(dir);
  return dir;
}

/** A work folder with an unpacked source whose .gitmodules declares `modules`. */
function source(modules: Record<string, { url: string; update?: string }>) {
  const workDir = scratch();
  const sourceDir = path.join(workDir, "src");
  mkdirSync(sourceDir);
  writeFileSync(path.join(sourceDir, ".gitmodules"), "declared below");
  const listing = Object.entries(modules).flatMap(([modulePath, module]) => [
    `submodule.${modulePath}.path=${modulePath}`,
    `submodule.${modulePath}.url=${module.url}`,
    ...(module.update ? [`submodule.${modulePath}.update=${module.update}`] : []),
  ]);
  return { workDir, sourceDir, listing };
}

/** Git as far as the module sees it: every command is recorded, and nothing touches a network. */
function fakeGit(listing: string[], options: { refuse?: boolean; onCheckout?: (folder: string) => void } = {}) {
  const calls: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const run: GitRunner = async (_command, args, runOptions) => {
    const { env, onLine } = runOptions!;
    calls.push({ args, env: env! });
    if (args[0] === "--version") onLine?.("git version 2.49.0");
    if (args[0] === "config") for (const line of listing) onLine?.(line);
    if (args.includes("ls-tree")) for (const line of listing) {
      const declared = /\.path=(.*)$/.exec(line)?.[1];
      if (declared) onLine?.(`160000 commit ${SHA}\t${declared}`);
    }
    if (args.includes("fetch") && options.refuse) {
      // What a server or Git could echo back must not reach the log.
      onLine?.(`fatal: Authentication failed (${TOKEN} / AUTHORIZATION: basic ${BASIC})`);
      return 128;
    }
    if (args.includes("checkout")) options.onCheckout?.(args[args.indexOf("--work-tree") + 1]);
    return 0;
  };
  const addresses = () => calls.filter((c) => c.args.includes("remote")).map((c) => c.args.at(-1)!);
  return { calls, run, addresses };
}

function options(dirs: { workDir: string; sourceDir: string }, run: GitRunner, extra: Partial<SubmoduleOptions> = {}) {
  const log: string[] = [];
  return {
    log,
    all: { ...dirs, rootDir: ".", repoUrl: APP, commit: SHA, credential, appendGitSuffix: true, pinHost: true, resolve, run, log: (_level: string, message: string) => void log.push(message), ...extra } satisfies SubmoduleOptions,
  };
}

/** Real Git against bare repositories in a folder that stands in for a host. */
function realGit() {
  const dir = scratch();
  const remotes = path.join(dir, "remotes");
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(dir, "no-config") };
  /** A bare `team/<name>.git` with one commit on main, made with a single fast-import. Returns the commit. */
  function remote(name: string, files: Record<string, string>, links: Record<string, string> = {}) {
    const bare = path.join(remotes, "team", `${name}.git`);
    execFileSync("git", ["init", "--bare", "--quiet", bare], { env });
    const stream = [
      "commit refs/heads/main", "mark :1", "committer Test <t@example.com> 0 +0000", "data 4", "init",
      ...Object.entries(files).flatMap(([file, text]) => [`M 100644 inline ${file}`, `data ${Buffer.byteLength(text)}`, text]),
      ...Object.entries(links).map(([modulePath, sha]) => `M 160000 ${sha} ${modulePath}`), "",
    ].join("\n");
    const marks = path.join(dir, `${name}.marks`);
    execFileSync("git", ["--git-dir", bare, "fast-import", "--quiet", `--export-marks=${marks}`], { env, input: stream });
    return readFileSync(marks, "utf8").trim().split(" ")[1];
  }
  /** A runner that reads `host` from the folder, keeping the rest of the module's Git settings. */
  const local = (host: string): GitRunner => (command, args, runOptions) => {
    const gitEnv = { ...runOptions!.env! };
    const count = Number(gitEnv.GIT_CONFIG_COUNT ?? 0);
    gitEnv[`GIT_CONFIG_KEY_${count}`] = `url.${pathToFileURL(remotes).href}/.insteadOf`;
    gitEnv[`GIT_CONFIG_VALUE_${count}`] = host;
    gitEnv.GIT_CONFIG_COUNT = String(count + 1);
    gitEnv.GIT_ALLOW_PROTOCOL = "https:file";
    return runBuildProcess(command, args, { ...runOptions, env: gitEnv });
  };
  return { dir, remote, local };
}

describe("submodule addresses", () => {
  const repository = new URL(APP);
  const address = (value: string) => sameHostUrl(value, repository, repository, true);

  it("accepts every way of naming a repository on the same host", () => {
    expect(address("../lib.git")).toBe("https://git.example.com/team/lib.git");
    expect(address("../../other/lib")).toBe("https://git.example.com/other/lib.git");
    expect(address("git@git.example.com:team/lib.git")).toBe("https://git.example.com/team/lib.git");
    expect(address("ssh://git@git.example.com:2222/team/lib.git")).toBe("https://git.example.com/team/lib.git");
    // Nothing from the address but the path survives: no user name, password or query.
    expect(address("https://someone:pw@git.example.com/team/lib.git?x=1#y")).toBe("https://git.example.com/team/lib.git");
  });

  it("refuses every other host, port and protocol", () => {
    for (const value of [
      "https://evil.example.org/team/lib.git",
      "https://git.example.com.evil.org/team/lib.git",
      "https://git.example.com@evil.org/team/lib.git",
      "https://git.example.com:8443/team/lib.git",
      "http://git.example.com/team/lib.git",
      "git://git.example.com/team/lib.git",
      "file:///etc/passwd",
      "git@evil.org:team/lib.git",
      "ssh://git@evil.org/team/lib.git",
      "//evil.org/team/lib.git",
      "ext::sh -c id",
      "helper::https://git.example.com/x",
      "/team/lib.git",
      "",
    ]) expect(address(value), value).toBeNull();
  });
});

describe("Git with a project's credential", () => {
  const header = (env: NodeJS.ProcessEnv) => Object.entries(env).filter(([key]) => key.startsWith("GIT_CONFIG_KEY_")).map(([, value]) => value).filter((value) => value?.includes("extraheader"));

  it("sends the token only as a header for its own origin, with redirects and helpers off", async () => {
    const env = await remoteGitEnvironment(APP, credential, { pin: true, resolve });
    expect(header(env)).toEqual(["http.https://git.example.com/.extraheader"]);
    const config = Object.fromEntries(Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]));
    expect(config).toMatchObject({ "http.followRedirects": "false", "http.proxy": "", "http.sslVerify": "true", "credential.helper": "", "http.curloptResolve": "git.example.com:443:93.184.216.34" });
    expect(env.GIT_ALLOW_PROTOCOL).toBe("https");
    for (const url of ["https://other.example.org/a/b.git", "https://git.example.com:8443/a/b.git"]) {
      const elsewhere = await remoteGitEnvironment(url, credential, { pin: false });
      expect(header(elsewhere)).toEqual([]);
      expect(JSON.stringify(elsewhere)).not.toContain(BASIC);
    }
    await expect(remoteGitEnvironment("https://git.example.com/a/b.git", credential, { pin: true, resolve: async () => ["10.0.0.5"] })).rejects.toThrow();
    await expect(remoteGitEnvironment("ssh://git@git.example.com/a/b.git", credential, { pin: false })).rejects.toThrow();
    await expect(remoteGitEnvironment("https://user:pw@git.example.com/a/b.git", credential, { pin: false })).rejects.toThrow();
  });
});

describe("fetching submodules", () => {
  it("does nothing for a repository without them", async () => {
    const workDir = scratch();
    const git = fakeGit([]);
    expect(await fetchSubmodules(options({ workDir, sourceDir: workDir }, git.run).all)).toBe(0);
    expect(git.calls).toEqual([]);
  });

  it("contacts only the repository's host, and contacts it not at all when nothing is there", async () => {
    const elsewhere = source({ other: { url: "https://evil.example.org/x/y.git" }, lookalike: { url: "https://git.example.com.evil.org/x.git" } });
    const git = fakeGit(elsewhere.listing);
    const run = options(elsewhere, git.run);
    expect(await fetchSubmodules(run.all)).toBe(0);
    expect(git.addresses()).toEqual([]);
    expect(run.log.filter((line) => line.includes("is not on git.example.com"))).toHaveLength(2);

    const mixed = source({ lib: { url: "../lib.git" }, other: { url: "git@evil.example.org:x/y.git" }, manual: { url: "../manual.git", update: "none" } });
    const second = fakeGit(mixed.listing);
    expect(await fetchSubmodules(options(mixed, second.run).all)).toBe(1);
    // The repository itself (for its pinned commits), then the one submodule.
    expect(second.addresses()).toEqual([APP, "https://git.example.com/team/lib.git"]);
    expect(second.calls.every((call) => !call.args.join(" ").includes(TOKEN) && !call.args.join(" ").includes(BASIC))).toBe(true);
    expect(readdirSync(mixed.workDir)).toEqual(["src"]);
  });

  it("fetches only what the project folder needs", async () => {
    const dirs = source({ "apps/web/theme": { url: "../theme.git" }, "apps/api/proto": { url: "../proto.git" } });
    const git = fakeGit(dirs.listing);
    expect(await fetchSubmodules(options(dirs, git.run, { rootDir: "apps/web" }).all)).toBe(1);
    expect(git.addresses()).toEqual([APP, "https://git.example.com/team/theme.git"]);
  });

  it("fails a connected project when a submodule cannot be read, without printing the token", async () => {
    const dirs = source({ lib: { url: "../lib.git" } });
    const run = options(dirs, fakeGit(dirs.listing, { refuse: true }).run, { commit: null });
    await expect(fetchSubmodules(run.all)).rejects.toThrow(/Could not clone the submodule lib from git\.example\.com/);
    expect(run.log.join("\n")).toContain("Authentication failed");
    expect(run.log.join("\n")).not.toContain(TOKEN);
    expect(run.log.join("\n")).not.toContain(BASIC);
  });

  it("leaves an unreadable submodule empty when there is no connection", async () => {
    const dirs = source({ lib: { url: "../lib.git" } });
    const run = options(dirs, fakeGit(dirs.listing, { refuse: true }).run, { commit: null, credential: null });
    expect(await fetchSubmodules(run.all)).toBe(0);
    expect(readdirSync(path.join(dirs.sourceDir, "lib"))).toEqual([]);
    expect(run.log.join("\n")).toMatch(/could not be cloned without signing in/);
  });

  it("refuses a submodule link that leaves the repository, and a folder reached through a link", async () => {
    const dirs = source({ lib: { url: "../lib.git" } });
    const escape = fakeGit(dirs.listing, { onCheckout: (folder) => symlinkSync(scratch(), path.join(folder, "out"), "junction") });
    await expect(fetchSubmodules(options(dirs, escape.run).all)).rejects.toThrow(/points outside the repository/);

    const linked = source({ "vendor/lib": { url: "../lib.git" } });
    const outside = scratch();
    symlinkSync(outside, path.join(linked.sourceDir, "vendor"), "junction");
    const git = fakeGit(linked.listing);
    const run = options(linked, git.run);
    expect(await fetchSubmodules(run.all)).toBe(0);
    expect(readdirSync(outside)).toEqual([]);
    expect(run.log.join("\n")).toMatch(/something else is already at its path/);
  });

  it("stops at the submodule limit", async () => {
    const dirs = source(Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`m${i}`, { url: `../m${i}.git` }])));
    await expect(fetchSubmodules(options(dirs, fakeGit(dirs.listing).run).all)).rejects.toThrow(/too many submodules/);
  });

  it("checks out nested submodules at their pinned commits with real Git", async () => {
    const { dir, remote, local } = realGit();
    const declare = (name: string, modulePath: string, url: string) => `[submodule "${name}"]\n\tpath = ${modulePath}\n\turl = ${url}\n`;
    const inner = remote("inner", { "inner.txt": "inner\n" });
    const lib = remote("lib", { "lib.txt": "lib\n", ".gitmodules": declare("deep", "deep", "../inner.git") }, { deep: inner });
    const gitmodules = declare("lib", "vendor/lib", "git@git.example.com:team/lib.git") + declare("other", "vendor/other", "https://other.example.org/x/y.git");
    const app = remote("app", { ".gitmodules": gitmodules }, { "vendor/lib": lib, "vendor/other": "c".repeat(40) });

    const workDir = path.join(dir, "work");
    const sourceDir = path.join(workDir, "src");
    mkdirSync(path.join(sourceDir, "vendor", "lib"), { recursive: true });
    writeFileSync(path.join(sourceDir, ".gitmodules"), gitmodules);
    const run = options({ workDir, sourceDir }, local("https://git.example.com/"), { commit: app });
    expect(await fetchSubmodules(run.all)).toBe(2);
    expect(readFileSync(path.join(sourceDir, "vendor", "lib", "lib.txt"), "utf8")).toBe("lib\n");
    expect(readFileSync(path.join(sourceDir, "vendor", "lib", "deep", "inner.txt"), "utf8")).toBe("inner\n");
    expect(existsSync(path.join(sourceDir, "vendor", "lib", ".git"))).toBe(false);
    expect(readdirSync(workDir)).toEqual(["src"]);
    expect(run.log).toContain("Fetched 2 submodules.");
  }, 300_000);
});

describe("source from a host without an archive API", () => {
  it("packs the pinned Bitbucket commit, fetched with real Git, into a release", async () => {
    const { dir, remote, local } = realGit();
    const sha = remote("app", { "package.json": '{"name":"app","scripts":{"start":"node index.js"}}', "index.js": "1\n" });
    const transport: ProviderTransport = async () => ({ status: 200, body: (async function* () { yield Buffer.from(JSON.stringify({ values: [{ name: "main", target: { hash: sha } }] })); })() });
    const api = publicProviderClient("bitbucket", "https://bitbucket.org/team/app.git", { resolve, transport, git: local("https://bitbucket.org/") });
    const request: BuildRequest = {
      deploymentId: "d1", runtime: { runtime: "node", installCommand: null, buildCommand: null, startCommand: null, outputDir: null }, rootDir: ".",
      source: { cloneUrl: "https://bitbucket.org/team/app.git", branch: "main", sha }, env: {}, log: () => {},
    };
    const result = await buildProviderSource(request, api, "team/app", { sha, requireBranchMatch: true }, path.join(dir, "work"));
    expect(result.commit.sha).toBe(sha);
    const packed: string[] = [];
    await tar.t({ file: result.archivePath, onReadEntry: (entry) => void packed.push(entry.path.replace(/^\.\//, "")) });
    expect(packed).toEqual(expect.arrayContaining(["package.json", "index.js"]));
  }, 300_000);
});
