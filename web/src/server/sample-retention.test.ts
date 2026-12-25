import { afterAll, beforeAll, expect, it } from "vitest";
import { upsertUser } from "@/server/auth/session";
import { getDb, schema } from "@/server/db";
import { runMonitorPass, SAMPLE_KEEP_MS } from "@/server/monitor";
import { PROBE_KEEP_MS, pruneStatusProbes } from "@/server/nest-status";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let serverId: string;
let projectId: string;
const now = new Date("2026-06-15T12:00:00Z");

beforeAll(async () => {
  ctx = await useFreshDb();
  const userId = (await upsertUser({ id: "retention-owner", name: "Owner", email: null, slackId: null })).id;
  // Never connected, so the monitor pass below only prunes.
  serverId = (await createServer(userId, "retention")).id;
  projectId = (await createProject(userId, {
    serverId, name: "sampled", port: 3900, runtime: "node", startCommand: "node server.js",
    repoUrl: "https://github.com/example/demo",
  })).id;
});

afterAll(async () => {
  await ctx.cleanup();
});

it("the monitor pass drops samples past their week and keeps the rest", async () => {
  const db = await getDb();
  const old = new Date(now.getTime() - SAMPLE_KEEP_MS - 60_000);
  const kept = new Date(now.getTime() - SAMPLE_KEEP_MS + 60_000);
  await db.insert(schema.usageSamples).values([{ serverId, at: old }, { serverId, at: kept }]);
  await db.insert(schema.projectSamples).values([{ projectId, at: old }, { projectId, at: kept }]);

  await runMonitorPass(undefined, now);

  expect((await db.select().from(schema.usageSamples)).map((row) => row.at)).toEqual([kept]);
  expect((await db.select().from(schema.projectSamples)).map((row) => row.at)).toEqual([kept]);
});

it("drops probes of every target past 90 days and keeps the rest", async () => {
  const db = await getDb();
  const old = new Date(now.getTime() - PROBE_KEEP_MS - 60_000);
  const kept = new Date(now.getTime() - PROBE_KEEP_MS + 60_000);
  await db.insert(schema.statusProbes).values(
    schema.statusProbes.target.enumValues.flatMap((target) => [{ target, checkedAt: old, ok: true }, { target, checkedAt: kept, ok: true }])
  );

  await pruneStatusProbes(now);

  const left = await db.select().from(schema.statusProbes);
  expect(left.map((row) => row.checkedAt)).toEqual(schema.statusProbes.target.enumValues.map(() => kept));
});
