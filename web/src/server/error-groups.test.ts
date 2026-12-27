import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDb, schema } from "@/server/db";
import { errorGroups } from "@/server/error-groups";
import { upsertUser } from "@/server/auth/session";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
let projectId: string;
const now = new Date("2026-11-04T12:00:00Z");

beforeAll(async () => {
  ctx = await useFreshDb();
  userId = (await upsertUser({ id: "eg1", name: "Errors", email: null, slackId: null })).id;
  const serverId = (await createServer(userId, "errors-r")).id;
  projectId = (await createProject(userId, {
    serverId,
    repoUrl: "https://github.com/sam/app.git",
    runtime: "node" as const,
    port: 8001,
    name: "Errors",
    slug: "errors",
  })).id;
});
afterAll(async () => {
  await ctx.cleanup();
});

describe("errorGroups", () => {
  it("counts every error, and a noisy one does not hide an older one", async () => {
    const db = await getDb();
    const noisy = 21_000;
    const start = Date.parse("2026-11-04T01:00:00Z");
    await db.insert(schema.analyticsErrors).values([
      { projectId, at: new Date("2026-11-03T10:00:00Z"), message: "TypeError: quiet", file: "app.js", line: 1 },
      // Before the 30 days.
      { projectId, at: new Date("2026-09-01T10:00:00Z"), message: "TypeError: quiet", file: "app.js", line: 1 },
    ]);
    for (let i = 0; i < noisy; i += 1000) {
      await db.insert(schema.analyticsErrors).values(
        Array.from({ length: 1000 }, (_, k) => ({ projectId, at: new Date(start + i + k), message: "TypeError: noisy", file: "app.js", line: 2 }))
      );
    }
    const groups = await errorGroups(userId, projectId, 30, now);
    expect(groups.map((g) => [g.message, g.count, g.firstSeen, g.lastSeen])).toEqual([
      ["TypeError: noisy", noisy, start, start + noisy - 1],
      ["TypeError: quiet", 1, Date.parse("2026-11-03T10:00:00Z"), Date.parse("2026-11-03T10:00:00Z")],
    ]);
  });
});
