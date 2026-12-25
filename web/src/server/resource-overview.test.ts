import { afterAll, beforeAll, expect, it } from "vitest";
import { createApiToken, principalFor } from "@/server/api-tokens";
import { apiResourceOverview } from "@/server/api-v1-more";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;

beforeAll(async () => {
  ctx = await useFreshDb();
});

afterAll(async () => {
  await ctx.cleanup();
});

it("answers for an account that has a project, with its newest sample", async () => {
  const user = await upsertUser({ id: "overview-owner", name: "Owner", email: null, slackId: null });
  const serverId = (await createServer(user.id, "overview-server")).id;
  const projectId = (
    await createProject(user.id, { repoUrl: "https://github.com/example/app.git", runtime: "node", serverId, name: "App", slug: "app", port: 3100 })
  ).id;
  const sample = { projectId, restarts: 0, cpuNs: 1 };
  await ctx.db.insert(schema.projectSamples).values([
    { ...sample, at: new Date(Date.now() - 120_000), memMb: 100, cpuPercent: 1 },
    { ...sample, at: new Date(Date.now() - 60_000), memMb: 200, cpuPercent: 2 },
  ]);
  const principal = (await principalFor((await createApiToken(user.id, { name: "overview", scopes: ["resources:read"] })).secret))!;

  const overview = await apiResourceOverview(principal, 24);

  expect(overview.servers[0].projects[0]).toMatchObject({ projectId, memNowMb: 200, memPeakMb: 200, cpuNowPercent: 2 });
});
