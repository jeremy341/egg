import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { upsertUser } from "@/server/auth/session";
import { newId } from "@/server/crypto";
import { schema } from "@/server/db";
import { runMonitorPass } from "@/server/monitor";
import { setNotifications } from "@/server/notify";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { publicStatus } from "@/server/status-page";
import { useFreshDb } from "@/server/test/db";
import { startMockSsh, type MockSsh } from "@/server/test/mock-ssh";

/** A server that stops answering must not leave its apps "up" at 100%, and its owner has to hear of it. */

const UP = "EGG_LoadState=loaded\nEGG_ActiveState=active\nEGG_SubState=running\nEGG_HTTP=200 0.01\n";
const T0 = new Date("2026-06-10T10:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let mock: MockSsh;
let serverId: string;
let projectId: string;
const titles: string[] = [];

const project = async () => (await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get())!;
const reachAt = (port: number) => ctx.db.update(schema.servers).set({ port }).where(eq(schema.servers.id, serverId));
const openDown = async () => (await ctx.db.select().from(schema.alertEvents)).filter((a) => a.type === "down" && !a.resolvedAt);

beforeAll(async () => {
  ctx = await useFreshDb();
  const userId = (await upsertUser({ id: "gone-user", name: "Sam", email: null, slackId: null })).id;
  const server = await createServer(userId, "gone-server", { host: "127.0.0.1", port: 1 });
  serverId = server.id;
  mock = await startMockSsh({
    authorizedKeys: [server.publicKey],
    handler: async (_command, stdin) => {
      const script = stdin.toString();
      if (script.includes("EGG_STATUS_0")) return { code: 0, stdout: `\nEGG_STATUS_0\n${UP}` };
      return { code: 0, stdout: "uid=0\nhome=/root\n" };
    },
  });
  await ctx.db.update(schema.servers)
    .set({ port: mock.port, hostKeyFingerprint: mock.hostKeyFingerprint, status: "connected" })
    .where(eq(schema.servers.id, serverId));
  const created = await createProject(userId, {
    serverId, name: "Far Away", repoUrl: "https://github.com/example/far", runtime: "node", startCommand: "node server.js", port: 3062,
  });
  projectId = created.id;
  await setNotifications(userId, projectId, { url: "https://discord.com/api/webhooks/123456789012345678/abc_DEF-123", on: "all" });
  await ctx.db.insert(schema.deployments).values({
    id: newId(), projectId, env: "production", state: "ready", isCurrent: true, branch: "main",
    releaseId: "r1", port: 3062, source: "manual", createdAt: T0,
  } as typeof schema.deployments.$inferInsert);
  await ctx.db.update(schema.projects).set({ statusKey: "unreachable-key" }).where(eq(schema.projects.id, projectId));
});

afterAll(async () => {
  await mock.stop();
  await ctx.cleanup();
});

it("marks apps unknown, leaves the gap out of uptime, and alerts both ways", async () => {
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    titles.push(String(JSON.parse(String(init?.body)).content).split("\n")[0]);
    return new Response(null, { status: 204 });
  });
  try {
    await runMonitorPass(undefined, at(0));
    expect((await project()).monitorState).toBe("up");

    await reachAt(1);
    await runMonitorPass(undefined, at(5));
    await runMonitorPass(undefined, at(10));
    // Two failed passes can be one bad minute.
    expect((await project()).monitorState).toBe("up");
    expect(titles).toEqual([]);

    await runMonitorPass(undefined, at(15));
    await runMonitorPass(undefined, at(20));
    expect((await project()).monitorState).toBe("unknown");
    expect(titles).toEqual(["Far Away: server unreachable"]);
    expect(await openDown()).toHaveLength(1);
    const during = (await publicStatus("unreachable-key", at(60 * 24)))!;
    expect(during).toMatchObject({ state: "unknown", unreachable: true, uptime: 100, incidents: [] });
    // A day spent wholly out of reach is not shown as answering.
    const later = (await publicStatus("unreachable-key", at(60 * 72)))!;
    expect(later.days.at(-2)!.state).toBe("none");

    await reachAt(mock.port);
    await runMonitorPass(undefined, at(25));
    expect((await project()).monitorState).toBe("up");
    expect(titles).toEqual(["Far Away: server unreachable", "Far Away: server reachable again"]);
    expect(await openDown()).toEqual([]);
    const after = (await publicStatus("unreachable-key", at(30)))!;
    expect(after).toMatchObject({ unreachable: false, uptime: 100 });
    const events = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.target, projectId));
    expect(events.filter((e) => e.action.startsWith("monitor.")).map((e) => [e.action, e.at])).toEqual([
      ["monitor.unreachable", at(5)],
      ["monitor.reachable", at(25)],
    ]);
  } finally {
    spy.mockRestore();
  }
}, 120_000);
