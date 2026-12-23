import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { FetchInit, FetchLike, FetchResponse } from "@/lib/sdk/egg";
import { run } from "../../scripts/egg-cli.mjs";

// CLI wrappers for endpoints that the API already serves: Score import,
// configuration security findings, and usage with its right-sizing advice.

const TOKEN = "egg_gapcommands_test_token_123456";
const BASE = "https://egg.example.com";
const ENV = { EGG_TOKEN: TOKEN, EGG_URL: BASE };

const scratch = mkdtempSync(join(tmpdir(), "egg-cli-gap-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function reply(status: number, body: unknown): FetchResponse {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => text };
}

type Call = { method: string; path: string; search: string; body: unknown };
type Handler = (call: { url: URL; init: FetchInit }) => FetchResponse;

const PROJECTS = { projects: [{ id: "p_1", slug: "my-app", name: "My app" }] };

async function egg(argv: string[], table: Record<string, Handler | FetchResponse> = {}) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (rawUrl, init) => {
    const url = new URL(rawUrl);
    calls.push({
      method: init.method,
      path: url.pathname,
      search: url.search,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    });
    const entry = table[`${init.method} ${url.pathname}`];
    if (!entry) return reply(404, { error: { code: "not_found", message: "Unknown fake route" } });
    return typeof entry === "function" ? entry({ url, init }) : entry;
  };
  let out = "";
  let err = "";
  const code = await run(argv, {
    env: ENV,
    fetch,
    stdout: { isTTY: true, write: (s: string) => void (out += s) },
    stderr: { write: (s: string) => void (err += s) },
  });
  return { code, out, err, calls };
}

const GET_PROJECTS = { "GET /api/v1/projects": reply(200, PROJECTS) };

describe("egg projects import-score", () => {
  it("sends the Score file, server and expanded repository, then reports names only", async () => {
    const file = join(scratch, "score.yaml");
    writeFileSync(file, "apiVersion: score.dev/v1b1\nmetadata:\n  name: api\n");
    const result = await egg(["projects", "import-score", file, "--server", "srv_1", "--repo", "sam/api", "--port", "3000"], {
      "POST /api/v1/projects/import-score": reply(200, {
        project: { id: "p_2", slug: "api" },
        composeFilePath: "compose.egg-score.yaml",
        composeYaml: "services:\n  web:\n    environment:\n      DATABASE_URL: postgres://secret-value\n",
        imported: { primaryService: "web", primaryPort: 8080, listenPort: 3000, environmentKeys: ["DATABASE_URL"] },
      }),
    });

    expect(result.code).toBe(0);
    const post = result.calls.find((call) => call.method === "POST");
    expect(post?.path).toBe("/api/v1/projects/import-score");
    expect(post?.body).toEqual({
      scoreYaml: "apiVersion: score.dev/v1b1\nmetadata:\n  name: api\n",
      serverId: "srv_1",
      repoUrl: "https://github.com/sam/api",
      port: 3000,
    });
    expect(result.out).toContain("Imported project api (p_2).");
    expect(result.out).toContain("compose.egg-score.yaml");
    expect(result.out).toContain("DATABASE_URL");
    expect(result.out).not.toContain("secret-value");
  });

  it("fails before any request when the file cannot be read", async () => {
    const result = await egg(["projects", "import-score", join(scratch, "missing.yaml"), "--server", "srv_1", "--repo", "sam/api"]);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("Could not read Score file");
    expect(result.calls).toHaveLength(0);
  });

  it("requires --server and --repo", async () => {
    const result = await egg(["projects", "import-score", "score.yaml", "--repo", "sam/api"]);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("needs --server");
    expect(result.calls).toHaveLength(0);
  });
});

describe("egg projects security", () => {
  const FINDING = {
    id: "f_1",
    kind: "mutable_image_tag",
    fingerprint: "prebuilt_image_tag",
    severity: "medium",
    detail: "This project deploys a prebuilt image using a tag that can change under it.",
    status: "open",
    firstSeenAt: "2026-12-01T00:00:00.000Z",
    lastSeenAt: "2026-12-01T00:00:00.000Z",
  };

  it("lists open findings with severity and kind", async () => {
    const result = await egg(["projects", "security", "my-app"], {
      ...GET_PROJECTS,
      "GET /api/v1/projects/p_1/security": reply(200, { projectId: "p_1", scannedAt: "2026-12-01T00:00:00.000Z", findings: [FINDING] }),
    });
    expect(result.code).toBe(0);
    expect(result.out).toContain("Last scan 2026-12-01T00:00:00.000Z");
    expect(result.out).toContain("SEVERITY");
    expect(result.out).toContain("medium");
    expect(result.out).toContain("mutable_image_tag");
  });

  it("says so when there are no open findings", async () => {
    const result = await egg(["projects", "security", "my-app"], {
      ...GET_PROJECTS,
      "GET /api/v1/projects/p_1/security": reply(200, { projectId: "p_1", scannedAt: null, findings: [] }),
    });
    expect(result.out).toBe("No open configuration findings. Never scanned.\n");
  });

  it("re-runs the checks with a POST to the scan route", async () => {
    const result = await egg(["projects", "security", "scan", "my-app"], {
      ...GET_PROJECTS,
      "POST /api/v1/projects/p_1/security/scan": reply(200, { projectId: "p_1", scannedAt: "2026-12-02T00:00:00.000Z", findings: [] }),
    });
    expect(result.code).toBe(0);
    expect(result.calls.at(-1)).toMatchObject({ method: "POST", path: "/api/v1/projects/p_1/security/scan" });
    expect(result.out).toContain("Last scan 2026-12-02T00:00:00.000Z");
  });
});

describe("egg usage commands", () => {
  it("rejects an unknown window before calling the server", async () => {
    const result = await egg(["projects", "usage", "my-app", "--window", "90d"], GET_PROJECTS);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("--window must be 24h, 7d or 30d.");
    expect(result.calls.some((call) => call.path.endsWith("/usage"))).toBe(false);
  });

  it("passes the window and shows missing figures as no data", async () => {
    const result = await egg(["projects", "usage", "my-app", "--window", "7d"], {
      ...GET_PROJECTS,
      "GET /api/v1/projects/p_1/usage": reply(200, {
        usage: {
          window: "7d",
          dataCoverage: { effectiveWindowHours: 48, retentionLimited: true },
          cpu: { mean: 12.5, p95: null, sampleCount: 4 },
          memory: { mean: 200, p95: 310, sampleCount: 4, unit: "MB" },
          restartCount: null,
        },
      }),
    });
    expect(result.code).toBe(0);
    expect(result.calls.at(-1)?.search).toBe("?window=7d");
    expect(result.out).toContain("Window    7d (48h of data, limited by retention)");
    expect(result.out).toContain("CPU       mean 12.5%, p95 no data (4 samples)");
    expect(result.out).toContain("Memory    mean 200 MB, p95 310 MB");
    expect(result.out).toContain("Restarts  no data");
  });

  it("states that recommendations are advisory", async () => {
    const result = await egg(["projects", "recommendations", "my-app"], {
      ...GET_PROJECTS,
      "GET /api/v1/projects/p_1/usage/recommendations": reply(200, {
        projectId: "p_1",
        window: "30d",
        recommendations: [
          { ruleId: "r1", scope: "project_service", title: "Memory headroom", message: "Peak memory is low.", advisoryOnly: true, evidence: { peakMb: 90 } },
        ],
      }),
    });
    expect(result.out).toContain("- Memory headroom: Peak memory is low.");
    expect(result.out).toContain("advisory only; nothing was changed.");
  });

  it("shows account-wide usage with a row per project", async () => {
    const result = await egg(["usage", "--window", "24h"], {
      "GET /api/v1/usage": reply(200, {
        usage: {
          window: "24h",
          generatedAt: "2026-12-02T00:00:00.000Z",
          sampleCoverageHours: 24,
          projects: [{ projectId: "p_1", slug: "my-app", memMeanMb: 100, memPeakMb: 150, cpuMeanPercent: 5, cpuPeakPercent: 20, sampleCount: 12 }],
          deployments: { total: 3, succeeded: 2, failed: 1, byState: {} },
          servers: [],
        },
      }),
    });
    expect(result.code).toBe(0);
    expect(result.calls.at(-1)?.search).toBe("?window=24h");
    expect(result.out).toContain("Deployments  3 total, 2 succeeded, 1 failed");
    expect(result.out).toContain("my-app");
    expect(result.out).toContain("MEM PEAK MB");
  });
});
