import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { createApiToken } from "@/server/api-tokens";
import { upsertUser } from "@/server/auth/session";
import { rateLimiter } from "@/server/rate-limit";
import { createServer } from "@/server/servers";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";
import { revealEnvVar } from "@/server/projects";
import { POST as importScoreRoute } from "@/app/api/v1/projects/import-score/route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let serverId: string;
let token: string;

beforeAll(async () => {
  ctx = await useFreshDb();
  const user = await upsertUser({ id: "score-import-owner", name: "Sam", email: null, slackId: null });
  serverId = (await createServer(user.id, "score-import-server")).id;
  token = (await createApiToken(user.id, { name: "score import", scopes: ["projects:write"] })).secret;
});

afterAll(async () => ctx.cleanup());
beforeEach(() => {
  vi.stubEnv("TRUST_PROXY", "1");
  rateLimiter().clear();
});
afterEach(() => vi.unstubAllEnvs());

describe("POST /api/v1/projects/import-score", () => {
  it("returns the created Compose project and stores imported environment values", async () => {
    const scoreYaml = readFileSync(new URL("./test/fixtures/score/score-standard.yaml", import.meta.url), "utf8");
    const request = new NextRequest("http://localhost:3000/api/v1/projects/import-score", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        scoreYaml,
        serverId,
        repoUrl: "https://github.com/example/web-app.git",
      }),
    });

    const response = await importScoreRoute(request, { params: Promise.resolve({}) });
    const result = await response.json();

    expect(response.status).toBe(201);
    expect(result).toMatchObject({
      project: {
        name: "web-app",
        deploymentMode: "compose",
        port: 8080,
        autoDeploy: false,
      },
      composeFilePath: "compose.egg-score.yaml",
      composeYaml: expect.stringContaining('image: "ghcr.io/example/web:1.2.3"'),
      imported: {
        primaryService: "web",
        primaryPort: 8080,
        listenPort: 8080,
        environmentKeys: ["FEATURE_FLAG", "LOG_LEVEL"],
      },
    });
    expect(JSON.stringify(result)).not.toContain("info");
    expect(await revealEnvVar(result.project.id, "LOG_LEVEL", "all")).toBe("info");
    expect(await revealEnvVar(result.project.id, "FEATURE_FLAG", "all")).toBe("true");
    // Only Score-created projects re-check score.yaml on every deploy.
    const row = await ctx.db.select({ scoreFile: schema.projects.scoreFile }).from(schema.projects).where(eq(schema.projects.id, result.project.id)).get();
    expect(row?.scoreFile).toBe(true);
  });
});
