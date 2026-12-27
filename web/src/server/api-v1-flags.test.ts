import { describe, expect, it } from "vitest";
import { ENDPOINTS } from "@/server/api-v1";
import { flagExtensions, OPERATION_FLAG_RULES, operationFlags } from "@/server/api-v1-flags";
import { buildAgentSpec, buildOpenApi } from "@/server/api-v1-openapi";
import { TOOLS } from "@/server/mcp";

/** DELETE operations that remove nothing. Each one needs a reason, and the test fails if one is destructive. */
const DELETE_NOT_DESTRUCTIVE: Record<string, string> = {
  disable_auto_deploy: "Turns automatic deploys off. Nothing is removed, and enable_auto_deploy turns it back on.",
};

type Doc = { paths: Record<string, Record<string, Record<string, unknown>>> };
type AgentOp = Record<string, unknown> & { operationId: string };

const doc = () => buildOpenApi() as unknown as Doc;
const docOp = (method: string, path: string) => doc().paths[path]![method.toLowerCase()]!;
const flagKeys = (op: Record<string, unknown>) => Object.keys(op).filter((key) => key.startsWith("x-")).sort();

describe("the operation flag table", () => {
  it("has one row per method and path, each with an explicit flag", () => {
    const keys = OPERATION_FLAG_RULES.map((rule) => `${rule.method} ${rule.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const rule of OPERATION_FLAG_RULES) {
      expect(rule.destructive === true || rule.sensitive === true, rule.path).toBe(true);
    }
  });

  it("matches a real operation for every row, so the table cannot rot", () => {
    for (const rule of OPERATION_FLAG_RULES) {
      const matches = ENDPOINTS.filter((ep) => ep.method === rule.method && ep.path === rule.path);
      expect(matches.length, `${rule.method} ${rule.path}`).toBeGreaterThanOrEqual(1);
    }
  });

  it("keeps the allowlist to real DELETE operations that are not destructive", () => {
    for (const id of Object.keys(DELETE_NOT_DESTRUCTIVE)) {
      const ep = ENDPOINTS.find((e) => e.id === id);
      expect(ep?.method, id).toBe("DELETE");
      expect(operationFlags(ep!).destructive, id).toBe(false);
    }
  });
});

describe("the flags in the generated documents", () => {
  it("flags every DELETE operation destructive, except the allowlisted ones", () => {
    for (const ep of ENDPOINTS.filter((e) => e.method === "DELETE")) {
      const op = docOp("DELETE", ep.path);
      expect(op["x-destructive"] === true, ep.id).toBe(!(ep.id in DELETE_NOT_DESTRUCTIVE));
    }
  });

  it("writes the same flags into the OpenAPI document and the agent spec, for every operation", () => {
    const agent = buildAgentSpec() as unknown as { operations: AgentOp[] };
    const agentById = new Map(agent.operations.map((op) => [op.operationId, op]));
    for (const ep of ENDPOINTS) {
      const flags = operationFlags(ep);
      const op = docOp(ep.method, ep.path);
      expect(flagKeys(op), ep.id).toEqual(Object.keys(flagExtensions(flags)).sort());
      expect(op["x-destructive"] === true, ep.id).toBe(flags.destructive);
      expect(op["x-sensitive"] === true, ep.id).toBe(flags.sensitive);
      const entry = agentById.get(ep.id)!;
      expect(entry["x-destructive"] === true, ep.id).toBe(flags.destructive);
      expect(entry["x-sensitive"] === true, ep.id).toBe(flags.sensitive);
    }
  });

  it("flags the cases the table adds, and leaves a plain read unflagged", () => {
    expect(docOp("GET", "/projects/{projectId}/env/values")).toMatchObject({ "x-sensitive": true });
    expect(docOp("PUT", "/smtp")).toMatchObject({ "x-sensitive": true });
    expect(docOp("POST", "/projects/{projectId}/env")).toMatchObject({ "x-sensitive": true });
    expect(docOp("PUT", "/projects/{projectId}/build-secrets/{name}")).toMatchObject({ "x-sensitive": true });
    expect(docOp("PUT", "/projects/{projectId}/jobs/{jobId}/steps")).toMatchObject({ "x-destructive": true });
    expect(docOp("DELETE", "/projects/{projectId}")).toMatchObject({ "x-destructive": true });
    expect(flagKeys(docOp("GET", "/projects"))).toEqual([]);
    expect(flagKeys(docOp("DELETE", "/projects/{projectId}/jobs/{jobId}"))).toEqual(["x-destructive"]);
  });

  it("gives the MCP tools a destructiveHint that matches the flag on every write", () => {
    for (const tool of TOOLS) {
      const ep = ENDPOINTS.find((e) => e.id === tool.name)!;
      expect(tool.annotations.destructiveHint, tool.name).toBe(!ep.readOnly && operationFlags(ep).destructive);
    }
    expect(TOOLS.find((t) => t.name === "replace_job_steps")!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});
