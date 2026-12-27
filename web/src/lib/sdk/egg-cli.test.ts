import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchInit, FetchLike, FetchResponse } from "./egg";
import { parseCli, run } from "../../../scripts/egg-cli.mjs";
import { refusal } from "@/server/test/v1-refusal";

const TOKEN = "egg_supersecrettokenvalue123";
const URL_BASE = "https://egg.example.com";
const ENV = { EGG_TOKEN: TOKEN, EGG_URL: URL_BASE };

// ------------------------------------------------------------------ fixtures

const deployment = (over: Record<string, unknown> = {}) => ({
  id: "dep_1",
  projectId: "p_1",
  projectSlug: "my-app",
  env: "production",
  state: "ready",
  source: "manual",
  branch: "main",
  sha: "abcdef1234567890",
  commit: "Fix the thing",
  pr: null,
  author: "sam",
  isCurrent: true,
  cleanedUp: false,
  error: null,
  createdAt: "2026-01-02T03:04:05.000Z",
  durationMs: 42_000,
  ...over,
});

const project = {
  id: "p_1",
  slug: "my-app",
  name: "My app",
  repo: "sam/my-app",
  branch: "main",
  runtime: "node",
  port: 3000,
  startCommand: "npm start",
  healthPath: "/",
  autoDeploy: true,
  buildLocation: "container",
  serverId: "srv_1",
  monitor: "up",
  state: "ready",
  latestDeployment: null,
};

const ME = {
  user: { name: "Sam" },
  token: { name: "laptop", scopes: ["projects:read", "logs:read"], expiresAt: "2027-01-01T00:00:00.000Z" },
  counts: { servers: 1, projects: 1 },
};

const USAGE = {
  serverId: "srv_1",
  cpuLoad: 0.5,
  cpus: 2,
  memUsedMb: 512,
  memTotalMb: 2048,
  diskUsedMb: 1024,
  diskTotalMb: 10240,
  checkedAt: "2026-01-02T03:04:05.000Z",
};

// ---------------------------------------------------------------- test harness

function reply(status: number, body: unknown): FetchResponse {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => text };
}

type Handler = (call: { url: URL; init: FetchInit }) => FetchResponse | Error | Promise<FetchResponse>;
type Routes = Record<string, FetchResponse | Handler>;

/** Answers by "METHOD /api/v1/path" (query ignored). An unknown route fails the test loudly. */
function routes(table: Routes) {
  const calls: { method: string; path: string; search: string; body: unknown; auth: string | undefined }[] = [];
  const fetch: FetchLike = async (rawUrl, init) => {
    const url = new URL(rawUrl);
    calls.push({
      method: init.method,
      path: url.pathname,
      search: url.search,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      auth: init.headers.Authorization,
    });
    const entry = table[`${init.method} ${url.pathname}`];
    if (!entry) return reply(404, { error: { code: "not_found", message: `No fake route for ${init.method} ${url.pathname}` } });
    const answer = typeof entry === "function" ? await entry({ url, init }) : entry;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { fetch, calls };
}

async function egg(
  argv: string[],
  table: Routes = {},
  env: Record<string, string | undefined> = ENV,
  options: { isTTY?: boolean; now?: number; requestTimeoutMs?: number } = {}
) {
  const { fetch, calls } = routes(table);
  let out = "";
  let err = "";
  const sleeps: number[] = [];
  let now = options.now ?? 0;
  const code: number = await run(argv, {
    env,
    fetch,
    stdout: { isTTY: options.isTTY ?? true, write: (s: string) => void (out += s) },
    stderr: { write: (s: string) => void (err += s) },
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
    now: () => now,
    timeoutMs: options.requestTimeoutMs,
  });
  return { code, out, err, calls, sleeps };
}

const PROJECTS = { "GET /api/v1/projects": reply(200, { projects: [project] }) };

// -------------------------------------------------------------------- parsing

describe("argument parsing", () => {
  it("reads a command, its arguments and the flags", () => {
    expect(parseCli(["projects", "show", "my-app", "--json"])).toMatchObject({
      ok: true,
      command: "projects show",
      args: ["my-app"],
      flags: { json: true, follow: false, help: false },
    });
    expect(parseCli(["deploy", "my-app", "--branch", "feat/x"])).toMatchObject({
      ok: true,
      command: "deploy",
      args: ["my-app"],
      flags: { branch: "feat/x" },
    });
    expect(parseCli(["deploy", "my-app", "--branch=feat/y"])).toMatchObject({ flags: { branch: "feat/y" } });
    expect(parseCli(["logs", "dep_1", "--follow"])).toMatchObject({ ok: true, command: "logs", flags: { follow: true } });
    expect(parseCli(["status"])).toMatchObject({ ok: true, command: "status", args: [] });
  });

  it("accepts the flags before the command too", () => {
    expect(parseCli(["--json", "whoami"])).toMatchObject({ ok: true, command: "whoami", flags: { json: true } });
  });

  it.each([
    [],
    ["fly"],
    ["projects"],
    ["projects", "show"],
    ["projects", "list", "extra"],
    ["deploy"],
    ["logs"],
    ["rollback"],
    ["whoami", "--nope"],
    ["deploy", "my-app", "--branch"],
    ["projects", "list", "--branch", "x"],
    ["projects", "list", "--follow"],
  ])("rejects invalid arguments %j", (...argv: string[]) => {
    const parsed = parseCli(argv);
    expect(parsed.ok).toBe(false);
  });
});

// ------------------------------------------------------------------ exit codes

describe("exit codes", () => {
  it("exits 2 for a usage error, prints the usage on stderr and makes no request", async () => {
    const r = await egg(["fly"]);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.calls).toHaveLength(0);
  });

  it("uses authentication exit 3 when EGG_TOKEN is missing and usage exit 2 when EGG_URL is missing", async () => {
    const noToken = await egg(["whoami"], {}, { EGG_URL: URL_BASE });
    expect(noToken.code).toBe(3);
    const noUrl = await egg(["whoami"], {}, { EGG_TOKEN: TOKEN });
    expect(noUrl.code).toBe(2);
    expect(noUrl.err).not.toContain(TOKEN);
    expect(noToken.calls.length + noUrl.calls.length).toBe(0);
  });

  it("exits 0 and prints the usage on stdout for --help and help, even without a token", async () => {
    for (const argv of [["--help"], ["help"], ["projects", "list", "--help"]]) {
      const r = await egg(argv, {}, {});
      expect(r.code).toBe(0);
      expect(r.out.length).toBeGreaterThan(0);
      expect(r.err).toBe("");
    }
  });

  it("exits 3 when authentication is rejected", async () => {
    const r = await egg(["whoami"], {
      "GET /api/v1/me": reply(401, { error: { code: "unauthorized", message: "That token is not valid." } }),
    });
    expect(r.code).toBe(3);
    expect(r.out).toBe("");
    expect(r.calls).toHaveLength(1);
  });

  it("exits 1 when the server cannot be reached", async () => {
    const r = await egg(["whoami"], { "GET /api/v1/me": () => new Error("connect ECONNREFUSED") });
    expect(r.code).toBe(1);
  });

  it("exits 4 when the project slug does not exist", async () => {
    const r = await egg(["projects", "show", "nope"], PROJECTS);
    expect(r.code).toBe(4);
  });

  it("exits 0 on success", async () => {
    const r = await egg(["whoami"], { "GET /api/v1/me": reply(200, ME) });
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
  });
});

// ------------------------------------------------------------------ the token

describe("the token is never printed", () => {
  const outputs = async () => {
    const results = [
      await egg(["whoami"], { "GET /api/v1/me": reply(200, ME) }),
      await egg(["whoami", "--json"], { "GET /api/v1/me": reply(200, ME) }),
      await egg(["whoami"], { "GET /api/v1/me": reply(401, { error: { code: "unauthorized", message: "Bad token." } }) }),
      await egg(["whoami"], { "GET /api/v1/me": () => new Error(`boom ${TOKEN}`) }),
      await egg(["fly"]),
      await egg(["--help"]),
      await egg(["whoami"], {}, { EGG_URL: URL_BASE }),
    ];
    return results.map((r) => r.out + r.err);
  };

  it("does not appear on stdout or stderr in any outcome", async () => {
    for (const text of await outputs()) expect(text).not.toContain(TOKEN);
  });

  it("is removed even when the server echoes it back in an error or in data", async () => {
    const echoed = await egg(["whoami"], {
      "GET /api/v1/me": reply(403, { error: { code: "forbidden", message: `Token ${TOKEN} may not do that.` } }),
    });
    expect(echoed.code).toBe(1);
    expect(echoed.err).not.toContain(TOKEN);
    expect(echoed.err).toContain("[hidden]");

    const data = await egg(["projects", "list", "--json"], {
      "GET /api/v1/projects": reply(200, { projects: [{ ...project, name: `leak ${TOKEN}` }] }),
    });
    expect(data.out).not.toContain(TOKEN);
  });

  it("is sent only as the bearer header", async () => {
    const r = await egg(["whoami"], { "GET /api/v1/me": reply(200, ME) });
    expect(r.calls[0].auth).toBe(`Bearer ${TOKEN}`);
    expect(r.calls[0].search).toBe("");
  });
});

// -------------------------------------------------------------------- commands

describe("egg whoami", () => {
  it("prints the API answer as JSON with --json", async () => {
    const r = await egg(["whoami", "--json"], { "GET /api/v1/me": reply(200, ME) });
    expect(JSON.parse(r.out)).toEqual(ME);
    expect(r.out.endsWith("\n")).toBe(true);
  });
});

describe("egg projects list and show", () => {
  it("lists projects as a table", async () => {
    const r = await egg(["projects", "list"], PROJECTS);
    expect(r.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/v1/projects"]);
    const lines = r.out.trimEnd().split("\n");
    expect(lines[1]).toContain("my-app");
    expect(lines[1]).toContain("My app");
  });

  it("lists as JSON with --json", async () => {
    const r = await egg(["projects", "list", "--json"], PROJECTS);
    expect(JSON.parse(r.out)).toEqual({ projects: [project] });
  });

  it("shows one project found by slug", async () => {
    const r = await egg(["projects", "show", "my-app"], {
      ...PROJECTS,
      "GET /api/v1/projects/p_1": reply(200, { project }),
    });
    expect(r.out).toContain("my-app");
    expect(r.out).toContain("sam/my-app");
    expect(r.out).toContain("3000");
    expect(r.calls.map((c) => c.path)).toEqual(["/api/v1/projects", "/api/v1/projects/p_1"]);
  });

  it("also accepts the project id", async () => {
    const r = await egg(["projects", "show", "p_1", "--json"], {
      ...PROJECTS,
      "GET /api/v1/projects/p_1": reply(200, { project }),
    });
    expect(JSON.parse(r.out)).toEqual({ project });
  });
});

describe("egg deploy", () => {
  const queued = deployment({ id: "dep_2", state: "queued", isCurrent: false });

  it("queues a deployment of the production branch", async () => {
    const r = await egg(["deploy", "my-app"], {
      ...PROJECTS,
      "POST /api/v1/projects/p_1/deployments": reply(202, { deployment: queued }),
    });
    expect(r.code).toBe(0);
    expect(r.calls[1]).toMatchObject({ method: "POST", path: "/api/v1/projects/p_1/deployments", body: {} });
    expect(r.out).toContain("dep_2");
    expect(r.out).toContain("queued");
  });

  it("deploys another branch with --branch", async () => {
    const r = await egg(["deploy", "my-app", "--branch", "feat/x"], {
      ...PROJECTS,
      "POST /api/v1/projects/p_1/deployments": reply(202, { deployment: { ...queued, env: "preview", branch: "feat/x" } }),
    });
    expect(r.calls[1].body).toEqual({ branch: "feat/x" });
    expect(r.out).toContain("feat/x");
  });

  it("prints the deployment as JSON with --json", async () => {
    const r = await egg(["deploy", "my-app", "--json"], {
      ...PROJECTS,
      "POST /api/v1/projects/p_1/deployments": reply(202, { deployment: queued }),
    });
    expect(JSON.parse(r.out)).toEqual({ deployment: queued });
  });

  it("exits 1 when the server refuses", async () => {
    const r = await egg(["deploy", "my-app"], {
      ...PROJECTS,
      "POST /api/v1/projects/p_1/deployments": reply(409, { error: { code: "conflict", message: "A deployment is already running." } }),
    });
    expect(r.code).toBe(1);
  });
});

describe("egg deployments list", () => {
  it("lists a project's deployments, newest first as the API gives them", async () => {
    const list = [deployment(), deployment({ id: "dep_0", state: "error", env: "preview", branch: "feat/x", isCurrent: false })];
    const r = await egg(["deployments", "list", "my-app"], {
      ...PROJECTS,
      "GET /api/v1/projects/p_1/deployments": reply(200, { deployments: list }),
    });
    const lines = r.out.trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain("dep_1");
    expect(lines[2]).toContain("error");
    expect(lines[2]).toContain("feat/x");
  });

  it("gives JSON with --json", async () => {
    const list = [deployment()];
    const r = await egg(["deployments", "list", "my-app", "--json"], {
      ...PROJECTS,
      "GET /api/v1/projects/p_1/deployments": reply(200, { deployments: list }),
    });
    expect(JSON.parse(r.out)).toEqual({ deployments: list });
  });
});

describe("egg logs", () => {
  const line = (id: number, message: string, level = "info") => ({ id, at: "2026-01-02T03:04:05.000Z", level, message });

  it("prints every build log line, following pages", async () => {
    const pages = [
      { deploymentId: "dep_1", lines: [line(1, "first"), line(2, "second")], nextAfter: 2, more: true },
      { deploymentId: "dep_1", lines: [line(3, "third", "error")], nextAfter: 3, more: false },
    ];
    let n = 0;
    const r = await egg(["logs", "dep_1"], {
      "GET /api/v1/deployments/dep_1/logs": () => reply(200, pages[n++]),
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain("first");
    expect(r.out).toContain("second");
    expect(r.out).toMatch(/error\s+third/);
    expect(r.calls.map((c) => c.search)).toEqual(["?after=0", "?after=2"]);
  });

  it("strips terminal control characters from log text", async () => {
    const r = await egg(["logs", "dep_1"], {
      "GET /api/v1/deployments/dep_1/logs": reply(200, {
        deploymentId: "dep_1",
        lines: [line(1, "\u001b[2J\u001b]0;pwned\u0007clean\u0000 text")],
        nextAfter: 1,
        more: false,
      }),
    });
    expect(r.out).not.toContain("\u001b");
    expect(r.out).not.toContain("\u0007");
    expect(r.out).toContain("clean text");
  });

  it("gives the lines as JSON with --json", async () => {
    const lines = [line(1, "only")];
    const r = await egg(["logs", "dep_1", "--json"], {
      "GET /api/v1/deployments/dep_1/logs": reply(200, { deploymentId: "dep_1", lines, nextAfter: 1, more: false }),
    });
    expect(JSON.parse(r.out)).toEqual({ deploymentId: "dep_1", lines });
  });

  it("with --follow keeps polling until the deployment finishes, then exits 0 when it is ready", async () => {
    const answers = [
      { deploymentId: "dep_1", lines: [line(1, "building")], nextAfter: 1, more: false },
      { deploymentId: "dep_1", lines: [line(2, "done")], nextAfter: 2, more: false },
      { deploymentId: "dep_1", lines: [], nextAfter: 2, more: false },
    ];
    const states = ["building", "ready"];
    let logCalls = 0;
    let stateCalls = 0;
    const r = await egg(["logs", "dep_1", "--follow"], {
      "GET /api/v1/deployments/dep_1/logs": () => reply(200, answers[Math.min(logCalls++, answers.length - 1)]),
      "GET /api/v1/deployments/dep_1": () => reply(200, { deployment: { ...deployment(), state: states[Math.min(stateCalls++, 1)], port: 3000, startedAt: null, finishedAt: null } }),
    });
    expect(r.code).toBe(0);
    expect(r.out.indexOf("building")).toBeLessThan(r.out.indexOf("done"));
    expect(r.sleeps.length).toBeGreaterThanOrEqual(1);
    // After the first page, only newer lines are asked for.
    const afters = r.calls.filter((c) => c.path.endsWith("/logs")).map((c) => c.search);
    expect(afters[0]).toBe("?after=0");
    expect(afters[1]).toBe("?after=1");
  });

  it("with --follow waits out a 429 and paces itself inside the log read allowance", async () => {
    const answers = [
      reply(429, { error: { code: "rate_limited", message: "slow down" } }),
      reply(200, { deploymentId: "dep_1", lines: [line(1, "a")], nextAfter: 1, more: false }),
    ];
    const states = ["building", "ready"];
    const r = await egg(["logs", "dep_1", "--follow"], {
      "GET /api/v1/deployments/dep_1/logs": () => answers.shift() ?? reply(200, { deploymentId: "dep_1", lines: [], nextAfter: 1, more: false }),
      "GET /api/v1/deployments/dep_1": () => reply(200, { deployment: { ...deployment({ state: states.shift() }), port: 3000, startedAt: null, finishedAt: null } }),
    });
    expect(r.code).toBe(0);
    expect(r.sleeps).toEqual([60_000, 7000]);
  });

  it("with --follow exits 1 when the deployment ends in error", async () => {
    const r = await egg(["logs", "dep_1", "--follow"], {
      "GET /api/v1/deployments/dep_1/logs": reply(200, { deploymentId: "dep_1", lines: [], nextAfter: 0, more: false }),
      "GET /api/v1/deployments/dep_1": reply(200, {
        deployment: { ...deployment({ state: "error", error: "Build failed." }), port: 3000, startedAt: null, finishedAt: null },
      }),
    });
    expect(r.code).toBe(1);
  });

  it("with --follow and --json prints one JSON line per log line", async () => {
    const answers = [{ deploymentId: "dep_1", lines: [line(1, "a"), line(2, "b")], nextAfter: 2, more: false }];
    const r = await egg(["logs", "dep_1", "--follow", "--json"], {
      "GET /api/v1/deployments/dep_1/logs": reply(200, answers[0]),
      "GET /api/v1/deployments/dep_1": reply(200, {
        deployment: { ...deployment(), port: 3000, startedAt: null, finishedAt: null },
      }),
    });
    const rows = r.out.trimEnd().split("\n").map((l) => JSON.parse(l));
    expect(rows.map((x: { message: string }) => x.message)).toEqual(["a", "b"]);
  });
});

describe("egg rollback", () => {
  it("queues a rollback and says what it did", async () => {
    const queued = deployment({ id: "dep_9", state: "queued", source: "rollback", isCurrent: false });
    const r = await egg(["rollback", "dep_1"], { "POST /api/v1/deployments/dep_1/rollback": reply(202, { deployment: queued }) });
    expect(r.code).toBe(0);
    expect(r.calls[0].method).toBe("POST");
    expect(r.out).toContain("dep_9");
    expect(r.out).toContain("dep_1");
  });

  it("gives JSON with --json and exits 1 on a refusal", async () => {
    const queued = deployment({ id: "dep_9", state: "queued" });
    const ok = await egg(["rollback", "dep_1", "--json"], { "POST /api/v1/deployments/dep_1/rollback": reply(202, { deployment: queued }) });
    expect(JSON.parse(ok.out)).toEqual({ deployment: queued });
    const no = await egg(["rollback", "dep_1"], {
      "POST /api/v1/deployments/dep_1/rollback": reply(409, { error: { code: "conflict", message: "That deployment is already live." } }),
    });
    expect(no.code).toBe(1);
  });
});

describe("egg env names", () => {
  const env = [
    { key: "DATABASE_URL", target: "all", value: "must-not-be-printed" },
    { key: "DEBUG", target: "preview" },
  ];

  it("lists names and targets, never values", async () => {
    const r = await egg(["env", "names", "my-app"], { ...PROJECTS, "GET /api/v1/projects/p_1/env": reply(200, { env }) });
    expect(r.out).toContain("DATABASE_URL");
    expect(r.out).toMatch(/DEBUG\s+preview/);
    expect(r.out).not.toContain("must-not-be-printed");
    expect(r.calls[1].method).toBe("GET");
  });

  it("gives JSON with --json", async () => {
    const r = await egg(["env", "names", "my-app", "--json"], { ...PROJECTS, "GET /api/v1/projects/p_1/env": reply(200, { env }) });
    expect(JSON.parse(r.out)).toEqual({ env });
  });
});

describe("egg env build-secret", () => {
  const secretValue = "npm_cli-build-secret-value-41c7";

  it("lists names and timestamps only", async () => {
    const names = [{ name: "NPM_TOKEN", createdAt: "2026-01-02T03:04:05.000Z", updatedAt: "2026-01-02T03:04:05.000Z" }];
    const r = await egg(["env", "build-secrets", "my-app"], { ...PROJECTS, "GET /api/v1/projects/p_1/build-secrets": reply(200, { names }) });
    expect(r.code).toBe(0);
    expect(r.out).toContain("NPM_TOKEN");
    expect(r.out).not.toContain(secretValue);
  });

  it("sends the value once in the body and never prints it back", async () => {
    const r = await egg(["env", "build-secret", "set", "my-app", "NPM_TOKEN", secretValue], {
      ...PROJECTS,
      "PUT /api/v1/projects/p_1/build-secrets/NPM_TOKEN": reply(200, { saved: { name: "NPM_TOKEN", createdAt: "x", updatedAt: "x" } }),
    });
    expect(r.code).toBe(0);
    expect(r.calls.find((c) => c.path.endsWith("/build-secrets/NPM_TOKEN"))?.body).toEqual({ value: secretValue });
    expect(r.out).not.toContain(secretValue);
    expect(r.err).not.toContain(secretValue);
  });

  it("refuses to remove a build secret unless --confirm repeats its name", async () => {
    const r = await egg(["env", "build-secret", "unset", "my-app", "NPM_TOKEN", "--confirm", "OTHER"], {
      ...PROJECTS,
    });
    expect(r.code).not.toBe(0);
    expect(r.calls.some((c) => c.path.endsWith("/build-secrets/NPM_TOKEN"))).toBe(false);
  });
});

describe("egg env pull", () => {
  // The server can repeat a key across targets; the file gets one line per key.
  const EXPORT = {
    "GET /api/v1/projects/p_1/env/export": reply(200, {
      env: [
        { key: "DATABASE_URL", target: "all", value: "__PLACEHOLDER__" },
        { key: "API_KEY", target: "production", value: "__PLACEHOLDER__" },
        { key: "DATABASE_URL", target: "preview", value: "__PLACEHOLDER__" },
      ],
    }),
  };

  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "egg-env-pull-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes every variable name once as KEY=__PLACEHOLDER__, sorted, with no values", async () => {
    const file = join(dir, "placeholders.env");
    const r = await egg(["env", "pull", "my-app", "--out", file], { ...PROJECTS, ...EXPORT });
    expect(r.code).toBe(0);
    const text = readFileSync(file, "utf8");
    const lines = text.split("\n").filter((line) => line && !line.startsWith("#"));
    expect(lines).toEqual(["API_KEY=__PLACEHOLDER__", "DATABASE_URL=__PLACEHOLDER__"]);
    expect(text).not.toContain("production");
    expect(text).not.toContain("preview");
  });

  it("refuses to overwrite a file it did not write", async () => {
    const file = join(dir, "existing.env");
    writeFileSync(file, "MINE=1\n", "utf8");
    const r = await egg(["env", "pull", "my-app", "--out", file], { ...PROJECTS, ...EXPORT });
    expect(r.code).toBe(2);
    expect(readFileSync(file, "utf8")).toBe("MINE=1\n");
  });

  it("replaces its own earlier file", async () => {
    const file = join(dir, "again.env");
    await egg(["env", "pull", "my-app", "--out", file], { ...PROJECTS, ...EXPORT });
    const r = await egg(["env", "pull", "my-app", "--out", file], { ...PROJECTS, ...EXPORT });
    expect(r.code).toBe(0);
  });

  it("writes nothing when the server sends anything but placeholders", async () => {
    const file = join(dir, "blocked.env");
    const bad = {
      "GET /api/v1/projects/p_1/env/export": reply(200, { env: [{ key: "LEAK", target: "all", value: "super-real-secret" }] }),
    };
    const r = await egg(["env", "pull", "my-app", "--out", file], { ...PROJECTS, ...bad });
    expect(r.code).toBe(1);
    expect(existsSync(file)).toBe(false);
  });

  it("gives JSON with --json", async () => {
    const file = join(dir, "j.env");
    const r = await egg(["env", "pull", "my-app", "--out", file, "--json"], { ...PROJECTS, ...EXPORT });
    expect(JSON.parse(r.out)).toEqual({ file, keys: 2 });
  });
});

describe("egg domains list", () => {
  const domains = [
    {
      id: "dom_1",
      domain: "app.example.com",
      status: "valid",
      port: 3000,
      projectId: "p_1",
      projectName: "My app",
      serverId: "srv_1",
      cname: "x.nest.example",
    },
  ];

  it("lists domains with their status and project", async () => {
    const r = await egg(["domains", "list"], { "GET /api/v1/domains": reply(200, { domains }) });
    const lines = r.out.trimEnd().split("\n");
    expect(lines[1]).toContain("app.example.com");
    expect(lines[1]).toContain("valid");
    expect(lines[1]).toContain("My app");
  });

  it("gives JSON with --json", async () => {
    const r = await egg(["domains", "list", "--json"], { "GET /api/v1/domains": reply(200, { domains }) });
    expect(JSON.parse(r.out)).toEqual({ domains });
  });
});

describe("egg status", () => {
  const servers = [{ id: "srv_1", nestUsername: "sam", host: "hackclub.app", status: "connected", lastCheckedAt: null, createdAt: "2026-01-01T00:00:00.000Z" }];
  const table: Routes = {
    "GET /api/v1/servers": reply(200, { servers }),
    "GET /api/v1/servers/srv_1/usage": reply(200, { usage: USAGE }),
  };

  it("prints CPU, memory and disk for each server", async () => {
    const r = await egg(["status"], table);
    expect(r.code).toBe(0);
    expect(r.out).toContain("hackclub.app");
    expect(r.out).toContain("512 / 2048 MB");
    expect(r.out).toContain("25%");
    expect(r.out).toContain("1024 / 10240 MB");
    expect(r.out).toContain("0.50");
  });

  it("gives the usage of every server as JSON with --json", async () => {
    const r = await egg(["status", "--json"], table);
    expect(JSON.parse(r.out)).toEqual({ servers: [{ ...servers[0], usage: USAGE }] });
  });

  it("exits 7 when a server cannot be measured due to an API server error", async () => {
    const two = [...servers, { ...servers[0], id: "srv_2", host: "other.host" }];
    const r = await egg(["status"], {
      "GET /api/v1/servers": reply(200, { servers: two }),
      "GET /api/v1/servers/srv_1/usage": reply(200, { usage: USAGE }),
      "GET /api/v1/servers/srv_2/usage": reply(502, { error: { code: "bad_gateway", message: "The container is unreachable." } }),
    });
    expect(r.code).toBe(7);
    expect(r.out).toContain("hackclub.app");
    expect(r.err).toContain("other.host");
  });
});

describe("expanded CLI contract", () => {
  it("accepts --token without EGG_TOKEN and never echoes it", async () => {
    const r = await egg(["whoami", "--token", TOKEN], { "GET /api/v1/me": reply(200, ME) }, { EGG_URL: URL_BASE });
    expect(r.code).toBe(0);
    expect(r.calls[0].auth).toBe(`Bearer ${TOKEN}`);
    expect(`${r.out}${r.err}`).not.toContain(TOKEN);
  });

  it("prints JSON automatically when stdout is piped and redacts secret fields", async () => {
    const data = { projects: [{ ...project, deploymentSecret: "hidden-value" }] };
    const r = await egg(["projects", "list"], { "GET /api/v1/projects": reply(200, data) }, ENV, { isTTY: false });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ projects: [{ ...project, deploymentSecret: "[redacted]" }] });
    expect(r.err).toBe("");
  });

  it("prints response secrets only with --show-secrets", async () => {
    const data = { projects: [{ ...project, deploymentSecret: "visible-on-request" }] };
    const r = await egg(["projects", "list", "--json", "--show-secrets"], { "GET /api/v1/projects": reply(200, data) });
    expect(JSON.parse(r.out)).toEqual(data);
  });

  it.each([
    [401, 3],
    [404, 4],
    [429, 6],
    [503, 7],
  ])("maps HTTP %i to exit code %i", async (status, code) => {
    const r = await egg(["whoami"], {
      "GET /api/v1/me": reply(status, { error: { code: "test_error", message: "request failed" } }),
    });
    expect(r.code).toBe(code);
  });

  it("maps an HTTP request timeout to exit 8", async () => {
    const r = await egg(
      ["whoami"],
      {
        "GET /api/v1/me": ({ init }) => new Promise((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
      },
      ENV,
      { requestTimeoutMs: 5 }
    );
    expect(r.code).toBe(8);
  }, 1000);

  it("sets environment values without printing them", async () => {
    const value = "postgres://user:password@db.example/private";
    const r = await egg(
      ["env", "set", "my-app", "DATABASE_URL", value],
      {
        ...PROJECTS,
        "PUT /api/v1/projects/p_1/env/DATABASE_URL": reply(200, { env: { key: "DATABASE_URL", target: "all" } }),
      }
    );
    expect(r.code).toBe(0);
    expect(r.calls[1].body).toEqual({ value });
    expect(`${r.out}${r.err}`).not.toContain(value);
  });

  it("keeps JSON output intact when a value also appears elsewhere in it", async () => {
    const answer = { env: { key: "FLAG", target: "all" }, ok: true, count: 1 };
    const routesFor = {
      ...PROJECTS,
      "PUT /api/v1/projects/p_1/env/FLAG": reply(200, answer),
      "GET /api/v1/env-sets": reply(200, { envSets: [{ id: "set_1", name: "Shared", isDefault: false, env: [] }] }),
      "PUT /api/v1/env-sets/set_1/env/FLAG": reply(200, answer),
    };
    for (const value of ["true", "1", "a"]) {
      for (const argv of [["env", "set", "my-app", "FLAG", value], ["env", "sets", "set", "Shared", "FLAG", value]]) {
        const r = await egg([...argv, "--json"], routesFor);
        expect(r.code, r.err).toBe(0);
        expect(JSON.parse(r.out)).toEqual(answer);
      }
    }
  });

  it("hides a value the server repeats in an error", async () => {
    const value = "hunter2-value";
    const refused = reply(400, { error: { code: "invalid_input", message: `Value ${value} is not allowed.` } });
    const routesFor = {
      ...PROJECTS,
      "PUT /api/v1/projects/p_1/env/FLAG": refused,
      "GET /api/v1/env-sets": reply(200, { envSets: [{ id: "set_1", name: "Shared", isDefault: false, env: [] }] }),
      "PUT /api/v1/env-sets/set_1/env/FLAG": refused,
    };
    for (const argv of [["env", "set", "my-app", "FLAG", value], ["env", "sets", "set", "Shared", "FLAG", value]]) {
      for (const extra of [[], ["--json"]]) {
        const r = await egg([...argv, ...extra], routesFor);
        expect(r.code).toBe(1);
        expect(r.err).not.toContain(value);
        expect(r.err).toContain("[hidden]");
      }
    }
  });

  it("waits for a created deployment and returns the completed deployment", async () => {
    const queued = deployment({ id: "dep_2", state: "queued" });
    const ready = deployment({ id: "dep_2", state: "ready" });
    const r = await egg(
      ["deploy", "create", "my-app", "--wait", "--json"],
      {
        ...PROJECTS,
        "POST /api/v1/projects/p_1/deployments": reply(202, { deployment: queued }),
        "GET /api/v1/deployments/dep_2": reply(200, { deployment: ready }),
      }
    );
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ deployment: ready });
  });

  it("returns exit 8 when --wait exceeds --timeout", async () => {
    const queued = deployment({ id: "dep_2", state: "queued" });
    const r = await egg(
      ["deploy", "create", "my-app", "--wait", "--timeout", "1s"],
      {
        ...PROJECTS,
        "POST /api/v1/projects/p_1/deployments": reply(202, { deployment: queued }),
        "GET /api/v1/deployments/dep_2": reply(200, { deployment: { ...queued, state: "building" } }),
      }
    );
    expect(r.code).toBe(8);
  });

  it("creates a GitHub project with the typed API fields", async () => {
    const created = { ...project, id: "p_2", slug: "new-app" };
    const r = await egg(
      ["projects", "create", "--name", "New app", "--server", "srv_1", "--repo", "sam/new-app", "--runtime", "node", "--branch", "stable"],
      { "POST /api/v1/projects": reply(201, { project: created }) }
    );
    expect(r.code).toBe(0);
    expect(r.calls[0].body).toEqual({
      name: "New app",
      serverId: "srv_1",
      repoUrl: "https://github.com/sam/new-app",
      runtime: "node",
      productionBranch: "stable",
    });
    expect(r.out).toContain("new-app");
  });

  it("updates and deletes a project using its slug and exact confirmation name", async () => {
    const update = await egg(
      ["projects", "update", "my-app", "--branch", "stable", "--auto-deploy", "false", "--port", "4000"],
      {
        ...PROJECTS,
        "PATCH /api/v1/projects/p_1": reply(200, { project: { ...project, branch: "stable", port: 4000, autoDeploy: false } }),
      }
    );
    expect(update.code).toBe(0);
    expect(update.calls[1].body).toEqual({ productionBranch: "stable", port: 4000, autoDeploy: false });

    const rejected = await egg(["projects", "delete", "my-app", "--confirm", "wrong"], PROJECTS);
    expect(rejected.code).toBe(2);
    expect(rejected.calls).toHaveLength(1);

    const deleted = await egg(
      ["projects", "delete", "my-app", "--confirm", "My app", "--remove-from-server"],
      {
        ...PROJECTS,
        "DELETE /api/v1/projects/p_1": reply(200, { deleted: true, projectId: "p_1", removedFromServer: true }),
      }
    );
    expect(deleted.code).toBe(0);
    expect(deleted.calls[1].search).toBe("?removeFromServer=true");
    expect(deleted.out).toContain("Recently deleted");
    expect(deleted.out).not.toContain("are gone");
  });

  it("deletes a service through the SDK with its confirmation name and removal option", async () => {
    const deleted = await egg(
      ["services", "delete", "my-app", "--confirm", "My app", "--remove-from-server"],
      {
        ...PROJECTS,
        "DELETE /api/v1/services/p_1": reply(200, { deleted: true, projectId: "p_1", removedFromServer: true }),
      }
    );
    expect(deleted.code).toBe(0);
    expect(deleted.calls[1]).toMatchObject({
      method: "DELETE",
      path: "/api/v1/services/p_1",
      search: "?removeFromServer=true",
      body: { confirmName: "My app" },
    });
    expect(deleted.out).toContain("Recently deleted");
  });

  it("shows and redeploys an existing deployment", async () => {
    const detail = { ...deployment(), port: 3000, startedAt: null, finishedAt: null };
    const shown = await egg(["deploy", "show", "dep_1"], { "GET /api/v1/deployments/dep_1": reply(200, { deployment: detail }) });
    expect(shown.code).toBe(0);
    expect(shown.out).toContain("dep_1");

    const queued = deployment({ id: "dep_2", state: "queued" });
    const redeployed = await egg(["deploy", "redeploy", "dep_1"], {
      "POST /api/v1/deployments/dep_1/redeploy": reply(202, { deployment: queued }),
    });
    expect(redeployed.code).toBe(0);
    expect(redeployed.calls[0].method).toBe("POST");
    expect(redeployed.out).toContain("dep_2");
  });

  it("adds, removes, and validates domains through the bearer API", async () => {
    const domain = {
      id: "dom_1",
      domain: "app.example.com",
      status: "pending",
      port: 3000,
      projectId: null,
      projectName: null,
      serverId: "srv_1",
      cname: "cname.nest.example",
    };
    const added = await egg(["domains", "add", "app.example.com", "--server", "srv_1", "--port", "3000"], {
      "POST /api/v1/domains": reply(201, { domain, instructions: { steps: ["Create a TXT record with value verify-secret."], cname: { name: "app", value: "cname.nest.example" }, txt: { name: "_verify", value: "verify-secret" } } }),
    });
    expect(added.code).toBe(0);
    expect(added.calls[0].body).toEqual({ serverId: "srv_1", domain: "app.example.com", port: 3000 });
    expect(added.out).not.toContain("verify-secret");

    const deleted = await egg(["domains", "remove", "app.example.com"], {
      "GET /api/v1/domains": reply(200, { domains: [domain] }),
      "DELETE /api/v1/domains/dom_1": reply(200, { removed: true, domainId: "dom_1" }),
    });
    expect(deleted.code).toBe(0);
    expect(deleted.calls[1].method).toBe("DELETE");

    const validated = await egg(["domains", "validate", "dom_1", "--json"], {
      "GET /api/v1/domains": reply(200, { domains: [domain] }),
      "POST /api/v1/domains/dom_1/verify": reply(200, { status: "valid", reason: null, app: { skipped: true } }),
    });
    expect(validated.code).toBe(0);
    expect(JSON.parse(validated.out)).toMatchObject({ status: "valid" });
  });

  it("removes an environment variable without returning or printing a value", async () => {
    const r = await egg(["env", "unset", "my-app", "DATABASE_URL", "--target", "preview"], {
      ...PROJECTS,
      "DELETE /api/v1/projects/p_1/env/DATABASE_URL": reply(200, { deleted: [{ key: "DATABASE_URL", target: "preview" }] }),
    });
    expect(r.code).toBe(0);
    expect(r.calls[1].method).toBe("DELETE");
    expect(r.calls[1].search).toBe("?target=preview");
    expect(r.out).not.toContain("postgres");
  });

  // The API refuses these without confirmName; each command already names its exact target.
  it.each([
    { argv: ["env", "rm", "my-app", "DATABASE_URL"], method: "DELETE", path: "/env/DATABASE_URL", confirmName: "DATABASE_URL" },
    { argv: ["hook", "rotate", "my-app"], method: "POST", path: "/hook/rotate", confirmName: "My app" },
    { argv: ["hook", "revoke", "my-app"], method: "DELETE", path: "/hook", confirmName: "My app" },
  ])("sends the confirmation the API requires: $argv.0 $argv.1", async ({ argv, method, path, confirmName }) => {
    const r = await egg(argv, {
      ...PROJECTS,
      [`${method} /api/v1/projects/p_1${path}`]: reply(200, { deleted: [], revoked: true, hook: { url: "https://egg.example.com/h/x" } }),
    });
    expect(r.code, r.err).toBe(0);
    expect(r.calls.at(-1)).toMatchObject({ method, body: { confirmName } });
    expect(refusal(r.calls.at(-1)!)).toBeNull();
  });
});
