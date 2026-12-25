import { describe, expect, it } from "vitest";
import type { ProviderTransport } from "./api";
import { createBitbucketApi, isBitbucketScope } from "./bitbucket";
import { validateCloneUrl, verifyWebhook } from "./index";

const resolve = async () => ["93.184.216.34"];
const SHA = "a".repeat(40);
type Call = { method: string; path: string; host: string; authorization?: string; body?: string };

/** A mocked Bitbucket API: `reply` returns the JSON (or text) for a request path. */
function mock(reply: (path: string) => unknown) {
  const calls: Call[] = [];
  const transport: ProviderTransport = async (req) => {
    calls.push({ method: req.method ?? "GET", path: req.path, host: req.hostname, authorization: req.headers.authorization, body: req.body });
    const data = reply(req.path);
    const text = typeof data === "string" ? data : JSON.stringify(data ?? {});
    return { status: data === undefined ? 404 : 200, body: (async function* () { yield Buffer.from(text); })() };
  };
  return { calls, client: (scope?: string, token = "bb-secret") => createBitbucketApi({ instance: "https://bitbucket.org", token, scope, resolve, transport }) };
}

const repo = (fullName: string, extra: Record<string, unknown> = {}) => ({
  uuid: `{${fullName}}`, full_name: fullName, is_private: true, scm: "git", mainbranch: { name: "main" }, updated_on: "2026-01-02T00:00:00Z",
  links: { clone: [{ name: "https", href: `https://someone@bitbucket.org/${fullName}.git` }] }, ...extra,
});

describe("Bitbucket Cloud API", () => {
  it("lists repositories workspace by workspace, on the API host, with a bearer token", async () => {
    const { calls, client } = mock((path) => {
      if (path.startsWith("/2.0/user/workspaces")) return { values: [{ workspace: { slug: "team" } }, { workspace: { slug: "me" } }] };
      if (path.startsWith("/2.0/repositories/team?pagelen=100&page=1")) return { values: [repo("team/app")], next: "https://api.bitbucket.org/2.0/repositories/team?page=2" };
      if (path.startsWith("/2.0/repositories/team?pagelen=100&page=2")) return { values: [repo("team/empty", { mainbranch: null }), repo("team/old", { scm: "hg" })] };
      if (path.startsWith("/2.0/repositories/me?")) return { values: [repo("me/site", { is_private: false })] };
    });
    const result = await client().listRepositories(1);
    // The clone URL never carries the account name Bitbucket puts in it.
    expect(result).toEqual({ nextPage: null, repositories: [
      { id: "{team/app}", fullName: "team/app", private: true, defaultBranch: "main", pushedAt: "2026-01-02T00:00:00Z", cloneUrl: "https://bitbucket.org/team/app.git" },
      expect.objectContaining({ fullName: "me/site", private: false }),
    ] });
    expect(calls.every((call) => call.host === "api.bitbucket.org" && call.authorization === "Bearer bb-secret" && !call.path.includes("bb-secret"))).toBe(true);
  });

  it("needs no workspace listing for a token scoped to a workspace or one repository", async () => {
    const { calls, client } = mock((path) => {
      if (path === "/2.0/repositories/team/app") return repo("team/app");
      if (path.startsWith("/2.0/repositories/team?")) return { values: [repo("team/app")] };
    });
    expect((await client("team/app").listRepositories(1)).repositories).toHaveLength(1);
    expect((await client("team").listRepositories(1)).repositories).toHaveLength(1);
    expect(calls.map((call) => call.path.split("?")[0])).toEqual(["/2.0/repositories/team/app", "/2.0/repositories/team"]);
    expect([isBitbucketScope("team"), isBitbucketScope("team/app"), isBitbucketScope("a/b/c"), isBitbucketScope("team/..")]).toEqual([true, true, false, false]);
  });

  it("pins a branch name, including one with slashes, to its exact commit", async () => {
    const { calls, client } = mock(() => ({ values: [{ name: "feature/a-2", target: { hash: "b".repeat(40) } }, { name: "feature/a", target: { hash: SHA.toUpperCase() } }] }));
    expect(await client().branchCommit("team/app", "feature/a")).toBe(SHA);
    expect(decodeURIComponent(calls[0].path)).toBe('/2.0/repositories/team/app/refs/branches?q=name="feature/a"&pagelen=10');
    await expect(client().branchCommit("team/app", "missing")).rejects.toThrow();
  });

  it("reads files for detection at one resolved commit and follows only its own next links", async () => {
    let branchReads = 0;
    const source = `https://api.bitbucket.org/2.0/repositories/team/app/src/${SHA}/`;
    const { client } = mock((path) => {
      if (path.includes("/refs/branches")) { branchReads++; return { values: [{ name: "main", target: { hash: SHA } }] }; }
      if (path.endsWith("max_depth=6&pagelen=100")) return { values: [{ type: "commit_directory", path: "src" }, { type: "commit_file", path: "package.json" }], next: `${source}?page=abc` };
      if (path.endsWith("?page=abc")) return { values: [{ type: "commit_file", path: "src/index.js" }] };
      if (path.endsWith("/package.json")) return '{"name":"demo"}';
    });
    const api = client();
    expect(await api.readTree("team/app", "main")).toEqual({ paths: ["package.json", "src/index.js"], truncated: false });
    expect(await api.readFile("team/app", "main", "package.json")).toBe('{"name":"demo"}');
    expect(branchReads).toBe(1);
    await expect(api.readFile("team/app", "main", "../x")).rejects.toThrow();
    const elsewhere = mock((path) => path.includes("/refs/") ? { values: [{ name: "main", target: { hash: SHA } }] } : { values: [], next: "https://evil.example.com/2.0/repositories/team/app/src/x" });
    await expect(elsewhere.client().readTree("team/app", "main")).rejects.toThrow();
  });

  it("reports a build status with Bitbucket's state names", async () => {
    const { calls, client } = mock(() => ({}));
    for (const state of ["pending", "success", "failure"] as const) await client().writeCommitStatus("team/app", SHA, state, "https://egg.example.com/p/1");
    expect(calls.map((call) => [call.method, call.path])).toEqual(Array(3).fill(["POST", `/2.0/repositories/team/app/commit/${SHA}/statuses/build`]));
    expect(calls.map((call) => JSON.parse(call.body!).state)).toEqual(["INPROGRESS", "SUCCESSFUL", "FAILED"]);
    expect(JSON.parse(calls[0].body!)).toMatchObject({ key: "egg-deploy", url: "https://egg.example.com/p/1" });
    await expect(client().writeCommitStatus("team/app", "short", "success", "https://egg.example.com")).rejects.toThrow();
  });

  it("serves only bitbucket.org, and only workspace/repository names", async () => {
    for (const instance of ["https://bitbucket.example.com", "https://bitbucket.org.evil.com", "http://bitbucket.org", "https://bitbucket.org/x"]) {
      expect(() => createBitbucketApi({ instance, resolve })).toThrow();
    }
    const { calls, client } = mock(() => repo("team/other"));
    await expect(client().getRepository("team/app")).rejects.toThrow();
    for (const name of ["team", "team/app/extra", "../app", "team/..", "team/a?b"]) await expect(client().getRepository(name)).rejects.toThrow();
    expect(calls).toHaveLength(1);
    expect(() => validateCloneUrl("bitbucket", "https://gitlab.com/team/app.git")).toThrow();
    expect(validateCloneUrl("bitbucket", "https://bitbucket.org/team/app.git")).toBe("https://bitbucket.org/team/app.git");
  });

  it("verifies Bitbucket's documented signature example and refuses anything else", () => {
    // The test vector from Bitbucket's "Manage webhooks" page.
    const secret = "It's a Secret to Everybody";
    const signature = "sha256=a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9";
    expect(verifyWebhook("bitbucket", "Hello World!", { "x-hub-signature": signature }, secret)).toBe(true);
    expect(verifyWebhook("bitbucket", "Hello World?", { "x-hub-signature": signature }, secret)).toBe(false);
    expect(verifyWebhook("bitbucket", "Hello World!", { "x-hub-signature": signature }, "another")).toBe(false);
    expect(verifyWebhook("bitbucket", "Hello World!", { "x-hub-signature-256": signature }, secret)).toBe(false);
    expect(verifyWebhook("bitbucket", "Hello World!", {}, secret)).toBe(false);
  });
});
