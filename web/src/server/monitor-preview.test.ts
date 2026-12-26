import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { upsertUser } from "@/server/auth/session";
import { newId } from "@/server/crypto";
import { schema } from "@/server/db";
import { runMonitorPass } from "@/server/monitor";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import { startMockSsh, type MockSsh } from "@/server/test/mock-ssh";

/** A preview waiting to build says nothing about production, which must go on being checked. */

const UP = "EGG_LoadState=loaded\nEGG_ActiveState=active\nEGG_SubState=running\nEGG_HTTP=200 0.01\n";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let mock: MockSsh;
let projectId: string;

const state = async () => (await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get())!.monitorState;
const deployment = (values: Partial<typeof schema.deployments.$inferInsert>) =>
  ctx.db.insert(schema.deployments).values({
    id: newId(), projectId, branch: "main", port: 3063, releaseId: newId(), source: "manual", createdAt: new Date(), ...values,
  } as typeof schema.deployments.$inferInsert);

beforeAll(async () => {
  ctx = await useFreshDb();
  const userId = (await upsertUser({ id: "preview-user", name: "Sam", email: null, slackId: null })).id;
  const server = await createServer(userId, "preview-server", { host: "127.0.0.1", port: 1 });
  mock = await startMockSsh({
    authorizedKeys: [server.publicKey],
    handler: async (_command, stdin) => {
      if (stdin.toString().includes("EGG_STATUS_0")) return { code: 0, stdout: `\nEGG_STATUS_0\n${UP}` };
      return { code: 0, stdout: "uid=0\nhome=/root\n" };
    },
  });
  await ctx.db.update(schema.servers)
    .set({ port: mock.port, hostKeyFingerprint: mock.hostKeyFingerprint, status: "connected" })
    .where(eq(schema.servers.id, server.id));
  projectId = (await createProject(userId, {
    serverId: server.id, name: "Busy", repoUrl: "https://github.com/example/busy", runtime: "node", startCommand: "node server.js", port: 3063,
  })).id;
  await deployment({ env: "production", state: "ready", isCurrent: true });
});

afterAll(async () => {
  await mock.stop();
  await ctx.cleanup();
});

it("keeps checking production while a preview is queued, and waits while production deploys", async () => {
  await deployment({ env: "preview", state: "queued", branch: "feature", isCurrent: false });
  await runMonitorPass();
  expect(await state()).toBe("up");

  await ctx.db.update(schema.projects).set({ monitorState: "unknown" }).where(eq(schema.projects.id, projectId));
  await deployment({ env: "production", state: "queued", isCurrent: false });
  await runMonitorPass();
  expect(await state()).toBe("unknown");
}, 60_000);
