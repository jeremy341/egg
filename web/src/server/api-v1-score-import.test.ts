import { describe, expect, it } from "vitest";
import { endpointById } from "@/server/api-v1";

describe("Score import API registration", () => {
  it("registers the create endpoint for HTTP, OpenAPI, and MCP consumers", () => {
    const endpoint = endpointById("import_score_project");

    expect(endpoint).toBeDefined();
    expect(endpoint).toMatchObject({
      method: "POST",
      path: "/projects/import-score",
      scope: "projects:write",
      bucket: "write",
      status: 201,
      tag: "Projects",
    });
    expect(endpoint!.input.safeParse({
      scoreYaml: "apiVersion: score.dev/v1b1",
      serverId: "server-1",
      repoUrl: "https://github.com/example/app.git",
      port: 3000,
    }).success).toBe(true);
  });
});
