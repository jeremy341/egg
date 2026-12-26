import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../../../scripts/egg-cli.mjs";
import { describeOperation, findOperation, listOperations, searchOperations } from "../../../scripts/egg-cli-groups/use-claude-api.mjs";
import { buildOpenApi } from "@/server/api-v1-openapi";
import type { FetchInit, FetchLike, FetchResponse } from "./egg";

const TOKEN = "egg_cli_context_token_must_not_be_saved_or_printed";
const URL = "https://egg.example.com";

const reply = (body: unknown): FetchResponse => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  text: async () => JSON.stringify(body),
});

describe("egg use and api commands", () => {
  let directory: string | undefined;
  afterEach(() => {
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  const contextPath = () => {
    directory = mkdtempSync(path.join(tmpdir(), "egg-cli-context-"));
    return path.join(directory, "context.json");
  };

  const invoke = async (argv: string[], env: Record<string, string | undefined> = {}) => {
    let out = "";
    let err = "";
    const code = await run(argv, {
      env,
      stdout: { isTTY: false, write: (text: string) => void (out += text) },
      stderr: { write: (text: string) => void (err += text) },
    });
    return { code, out, err };
  };

  it("saves, shows and clears the local default scope", async () => {
    const file = contextPath();
    const env = { EGG_CONTEXT_FILE: file };
    expect((await invoke(["use", "my-project", "--org", "acme", "--env", "preview"], env)).code).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ project: "my-project", organization: "acme", environment: "preview" });

    const shown = await invoke(["context", "show", "--json"], env);
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.out)).toEqual({ project: "my-project", organization: "acme", environment: "preview" });

    expect((await invoke(["context", "clear"], env)).code).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect((await invoke(["context", "clear"], env)).code).toBe(0);
  });

  it("ignores a command-line token for offline context storage and output", async () => {
    const file = contextPath();
    const result = await invoke(["use", "my-project", "--token", TOKEN], { EGG_CONTEXT_FILE: file });
    expect(result.code).toBe(0);
    expect(readFileSync(file, "utf8")).not.toContain(TOKEN);
    expect(`${result.out}${result.err}`).not.toContain(TOKEN);
  });

  it("calls rawRequest with the API method, path, query and JSON body", async () => {
    const file = contextPath();
    const bodyFile = path.join(directory!, "body.json");
    const requestBody = { enabled: false };
    writeFileSync(bodyFile, JSON.stringify(requestBody));
    let call: { url: URL; init: FetchInit } | undefined;
    const fetch: FetchLike = async (rawUrl, init) => {
      call = { url: new globalThis.URL(rawUrl), init };
      return reply({ updated: true });
    };
    let out = "";
    const code = await run(["api", "PATCH", "/projects/p_1", "--confirm", "p_1", "--body", bodyFile, "--query", "dryRun=false", "--token", TOKEN], {
      env: { EGG_TOKEN: TOKEN, EGG_URL: URL, EGG_CONTEXT_FILE: file },
      fetch,
      stdout: { isTTY: false, write: (text: string) => void (out += text) },
      stderr: { write: () => undefined },
    });
    expect(code).toBe(0);
    expect(call?.init.method).toBe("PATCH");
    expect(call?.url.pathname).toBe("/api/v1/projects/p_1");
    expect(call?.url.searchParams.get("dryRun")).toBe("false");
    expect(JSON.parse(String(call?.init.body))).toEqual(requestBody);
    expect(JSON.parse(out)).toEqual({ updated: true });
    expect(out).not.toContain(TOKEN);
  });

  it.each([undefined, "wrong"])("rejects destructive API calls without matching confirmation (%s)", async (confirmation) => {
    const argv = ["api", "DELETE", "/api/v1/projects/p_1", ...(confirmation ? ["--confirm", confirmation] : [])];
    const result = await invoke(argv, { EGG_TOKEN: TOKEN, EGG_URL: URL });
    expect(result.code).toBe(2);
  });
});

/** A small OpenAPI document shaped like the one /api/v1/openapi.json serves. */
const OPENAPI = {
  openapi: "3.1.0",
  paths: {
    "/projects/{projectId}/resource-limits": {
      get: {
        operationId: "get_project_resource_limits",
        tags: ["Projects"],
        summary: "Read project resource limits",
        description: "Return the project's production CPU and memory ceilings.",
        security: [{ bearerAuth: ["projects:read"] }],
        parameters: [{ name: "projectId", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": {}, "404": {} },
      },
      put: {
        operationId: "set_project_resource_limits",
        tags: ["Projects"],
        summary: "Set project resource limits",
        description: "Set or clear the project's ceilings.",
        security: [{ bearerAuth: ["projects:write"] }],
        "x-destructive": true,
        parameters: [{ name: "projectId", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["cpuCores"],
                properties: {
                  cpuCores: { type: "number", description: "CPU ceiling in cores." },
                  memoryLimitMb: { type: ["integer", "null"] },
                },
              },
            },
          },
        },
        responses: { "200": {}, "400": {} },
      },
    },
    "/projects/{projectId}/resources/quota": {
      get: {
        operationId: "get_resource_quota",
        tags: ["Resources"],
        summary: "Read a project's resource limits and usage",
        description: "Read the CPU and memory limits for one project.",
        security: [{ bearerAuth: ["resources:read"] }],
        parameters: [{ name: "projectId", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": {} },
      },
    },
    "/me": {
      get: { operationId: "get_me", tags: ["Account"], summary: "Who this token is", security: [{ bearerAuth: [] }], responses: { "200": {} } },
    },
  },
};

describe("egg api search and describe", () => {
  const invokeWithDocument = async (argv: string[]) => {
    let url = "";
    const fetch: FetchLike = async (rawUrl) => {
      url = rawUrl;
      return reply(OPENAPI);
    };
    let out = "";
    let err = "";
    const code = await run(argv, {
      env: { EGG_TOKEN: TOKEN, EGG_URL: URL },
      fetch,
      stdout: { isTTY: false, write: (text: string) => void (out += text) },
      stderr: { write: (text: string) => void (err += text) },
    });
    return { code, out, err, url };
  };

  it("search reads the OpenAPI document and lists operations with every word, best match first", async () => {
    // Unquoted: the words arrive as separate arguments.
    const result = await invokeWithDocument(["api", "search", "project", "limits"]);
    expect(result.code).toBe(0);
    expect(result.url).toBe(`${URL}/api/v1/openapi.json`);
    const operations = result.out.trim().split("\n").slice(1).map((line) => line.split(/\s{2,}/)[0]);
    expect(operations).toEqual(["get_project_resource_limits", "set_project_resource_limits", "get_resource_quota"]);

    // --json gives every match, not the 25 the table shows.
    const json = await invokeWithDocument(["api", "search", "limits", "--json"]);
    const parsed = JSON.parse(json.out);
    expect(parsed.total).toBe(3);
    expect(parsed.operations).toHaveLength(3);
    expect(parsed.operations[0]).toMatchObject({ operationId: "get_project_resource_limits", method: "GET" });
  });

  it("search finds nothing when one word matches no operation, and needs at least one word", async () => {
    const none = await invokeWithDocument(["api", "search", "limits", "zzz"]);
    expect(none.code).toBe(0);
    expect(none.out).toContain("No API operation matches");
    expect((await invokeWithDocument(["api", "search"])).code).toBe(2);
  });

  it("describe prints the method, path, scope, flags, parameters, body fields and responses", async () => {
    const result = await invokeWithDocument(["api", "describe", "set_project_resource_limits"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("PUT /projects/{projectId}/resource-limits");
    expect(result.out).toContain("Scope: projects:write");
    expect(result.out).toContain("Flags: destructive");
    expect(result.out).toContain("projectId (path, required, string)");
    expect(result.out).toContain("cpuCores (number, required) - CPU ceiling in cores.");
    expect(result.out).toContain("memoryLimitMb (integer | null)");
    expect(result.out).toContain("Responses: 200, 400");
  });

  it("every operation of the served document can be found by its id and described", () => {
    const doc = buildOpenApi();
    const rows = listOperations(doc);
    expect(rows.length).toBeGreaterThan(100);
    for (const row of rows) {
      expect(findOperation(doc, row.operationId), row.operationId).not.toBeNull();
      expect(searchOperations(doc, row.operationId).map((hit) => hit.operationId), row.operationId).toContain(row.operationId);
      expect(describeOperation(row), row.operationId).toContain(`${row.method} ${row.path}`);
    }
  });

  it("describe on an unknown id is a usage error that suggests the nearest operations", async () => {
    const result = await invokeWithDocument(["api", "describe", "get_project_limits"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("No API operation named get_project_limits");
    expect(result.err).toContain("get_project_resource_limits");
  });
});
