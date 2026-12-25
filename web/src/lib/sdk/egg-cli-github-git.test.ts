import { describe, expect, it } from "vitest";
import type { FetchInit, FetchLike, FetchResponse } from "./egg";
import { run } from "../../../scripts/egg-cli.mjs";
import { refusal } from "@/server/test/v1-refusal";

const TOKEN = "egg_githubgroupsecrettoken123";
const ENV = { EGG_TOKEN: TOKEN, EGG_URL: "https://egg.example.com" };

function reply(status: number, body: unknown): FetchResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  };
}

type Routes = Record<string, FetchResponse>;

function routes(table: Routes) {
  const calls: { method: string; path: string; search: string; auth: string | undefined }[] = [];
  const fetch: FetchLike = async (rawUrl, init: FetchInit) => {
    const url = new URL(rawUrl);
    calls.push({
      method: init.method,
      path: url.pathname,
      search: url.search,
      auth: init.headers.Authorization,
    });
    return table[`${init.method} ${url.pathname}`] ?? reply(404, { error: { code: "not_found", message: "No fake route." } });
  };
  return { fetch, calls };
}

async function egg(argv: string[], table: Routes) {
  const { fetch, calls } = routes(table);
  let out = "";
  let err = "";
  const code = await run(argv, {
    env: ENV,
    fetch,
    isTTY: true,
    stdout: { isTTY: true, write: (text: string) => void (out += text) },
    stderr: { write: (text: string) => void (err += text) },
  });
  return { code, out, err, calls };
}

describe("github-git CLI group", () => {
  it("shows GitHub status as redacted JSON and lists installations", async () => {
    const result = await egg(["github", "status", "--json"], {
      "GET /api/v1/github/status": reply(200, {
        connected: true,
        installations: [{ id: 123, accountLogin: "acme", accountType: "Organization", createdAt: "2026-01-01T00:00:00.000Z", token: "ghs_never_print_this" }],
      }),
    });

    expect(result.code).toBe(0);
    expect(result.calls).toMatchObject([{ method: "GET", path: "/api/v1/github/status", search: "" }]);
    expect(JSON.parse(result.out)).toEqual({
      connected: true,
      installations: [{ id: 123, accountLogin: "acme", accountType: "Organization", createdAt: "2026-01-01T00:00:00.000Z", token: "[redacted]" }],
    });
    expect(result.out).not.toContain("ghs_never_print_this");

    const installationList = await egg(["github", "installations"], {
      "GET /api/v1/github/status": reply(200, {
        connected: true,
        installations: [{ id: 123, accountLogin: "acme", accountType: "Organization", createdAt: "2026-01-01T00:00:00.000Z" }],
      }),
    });

    expect(installationList.code).toBe(0);
    expect(installationList.calls).toMatchObject([{ method: "GET", path: "/api/v1/github/status", search: "" }]);
    expect(installationList.out).toContain("123");
    expect(installationList.out).toContain("acme");
    expect(installationList.err).toBe("");
  });

  it("passes the installation and selectors for branches and Dockerfiles", async () => {
    const result = await egg(["github", "branches", "sam/app", "--installation", "42", "--limit", "10"], {
      "GET /api/v1/github/branches": reply(200, { branches: [{ name: "main" }, { name: "stable" }] }),
    });

    expect(result.code).toBe(0);
    expect(result.calls).toMatchObject([
      { method: "GET", path: "/api/v1/github/branches", search: "?installation=42&repo=sam%2Fapp&limit=10" },
    ]);
    expect(result.out).toContain("main");
    expect(result.err).toBe("");

    const dockerfiles = await egg(["github", "dockerfiles", "sam/app", "--installation", "42", "--ref", "stable"], {
      "GET /api/v1/github/dockerfiles": reply(200, { dockerfiles: ["Dockerfile", "services/api/Dockerfile"] }),
    });
    expect(dockerfiles.code).toBe(0);
    expect(dockerfiles.calls).toMatchObject([
      { method: "GET", path: "/api/v1/github/dockerfiles", search: "?installation=42&repo=sam%2Fapp&ref=stable" },
    ]);
    expect(dockerfiles.out).toContain("Dockerfile");
    expect(dockerfiles.err).toBe("");
  });

  it("rejects branch and Dockerfile lookups without an installation id", async () => {
    const branches = await egg(["github", "branches", "sam/app"], {});
    const dockerfiles = await egg(["github", "dockerfiles", "sam/app"], {});
    expect(branches.code).toBe(2);
    expect(branches.calls).toEqual([]);
    expect(dockerfiles.code).toBe(2);
    expect(dockerfiles.calls).toEqual([]);
  });

  it("passes repository selectors and redacts secret fields from contents", async () => {
    const result = await egg(["github", "contents", "sam/app", "src", "--installation", "7", "--branch", "stable", "--json"], {
      "GET /api/v1/github/contents": reply(200, {
        entries: [{ path: "src/server.ts", type: "file", token: "ghp_do_not_print_this" }],
      }),
    });

    expect(result.code).toBe(0);
    expect(result.calls).toMatchObject([
      { method: "GET", path: "/api/v1/github/contents", search: "?installation=7&repo=sam%2Fapp&path=src&ref=stable" },
    ]);
    expect(refusal(result.calls[0])).toBeNull();
    expect(JSON.parse(result.out)).toEqual({ entries: [{ path: "src/server.ts", type: "file", token: "[redacted]" }] });
    expect(result.out).not.toContain("ghp_do_not_print_this");
  });

  it("extracts Dockerfile build metadata without printing raw argument values", async () => {
    const result = await egg(["github", "dockerfile-info", "sam/app", "Dockerfile", "--installation", "7", "--branch", "stable"], {
      "GET /api/v1/github/contents": reply(200, {
        content: [
          "FROM node:22-alpine",
          "WORKDIR /app",
          "ARG PRIVATE_TOKEN=do-not-print-this",
          "ENV API_KEY=also-do-not-print-this",
          "RUN npm ci",
          "EXPOSE 3000",
          'CMD ["node", "server.js"]',
        ].join("\n"),
      }),
    });

    expect(result.code).toBe(0);
    expect(result.calls).toMatchObject([
      { method: "GET", path: "/api/v1/github/contents", search: "?installation=7&repo=sam%2Fapp&path=Dockerfile&ref=stable" },
    ]);
    expect(result.out).toContain("3000");
    expect(result.out).not.toContain("do-not-print-this");
    expect(result.out).not.toContain("also-do-not-print-this");
  });
});
