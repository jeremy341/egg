import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as tar from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuildRequest } from "@/server/deploy/build";
import { providerGitCredential } from "./git-fetch";

const fetched = vi.hoisted(() => vi.fn(async () => 0));
vi.mock("./submodules", () => ({ fetchSubmodules: fetched }));

const { buildProviderSource } = await import("./source");

const sha = "a".repeat(40);
const credential = providerGitCredential("gitlab", "https://git.example.com", "token-for-submodules");

describe("signing in for submodules", () => {
  let dir: string;
  beforeEach(async () => {
    fetched.mockClear();
    dir = mkdtempSync(path.join(tmpdir(), "egg-private-submodules-"));
    mkdirSync(path.join(dir, "fixture", "root"), { recursive: true });
    writeFileSync(path.join(dir, "fixture", "root", "package.json"), '{"scripts":{"start":"node app.js"}}');
    await tar.c({ gzip: true, cwd: path.join(dir, "fixture"), file: path.join(dir, "fixture.tar.gz"), fs: fsPromises }, ["root"]);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

  async function build(privateSubmodules?: boolean) {
    const api = {
      branchCommit: async () => sha,
      downloadArchive: async (_repo: string, _sha: string, destination: string) => { writeFileSync(destination, readFileSync(path.join(dir, "fixture.tar.gz"))); },
      gitCredential: () => credential,
    };
    const request: BuildRequest = {
      deploymentId: "d", runtime: { runtime: "node", installCommand: null, buildCommand: null, startCommand: null, outputDir: null }, rootDir: ".",
      source: { cloneUrl: "https://git.example.com/a/b.git", branch: "main", privateSubmodules }, env: {}, log: () => {},
    };
    await buildProviderSource(request, api, "a/b", { sha, requireBranchMatch: true }, path.join(dir, `work-${String(privateSubmodules)}`));
    return fetched.mock.lastCall;
  }

  it("withholds the Git connection unless the project turned private submodules on", async () => {
    expect(await build()).toEqual([expect.objectContaining({ credential: null, signInOff: true })]);
    expect(await build(false)).toEqual([expect.objectContaining({ credential: null, signInOff: true })]);
    expect(await build(true)).toEqual([expect.objectContaining({ credential, signInOff: false })]);
  });
});
