import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { runMonitorPass } from "@/server/monitor";
import { setNotifications } from "@/server/notify";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import { startMockSsh, type MockSsh } from "@/server/test/mock-ssh";

/** A timer starts a job with nobody watching; the monitor pass has to find out how it went. */

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let mock: MockSsh;
let projectId: string;
let journal = "";

const fail = (err: unknown) => { throw err; };
const runId = (n: number) => n.toString(16).padStart(32, "0");
const failedRun = (n: number, endedMs: number) =>
  `${Math.floor(endedMs / 1000)}.000000 nest egg-job-run[1]: EGG_JOB_RUN_END:${runId(n)}:exit-code:exited:3`;
const jobAlerts = () => ctx.db.select().from(schema.alertEvents).where(eq(schema.alertEvents.type, "job"));
const runs = () => ctx.db.select().from(schema.scheduledJobRuns);

beforeAll(async () => {
  ctx = await useFreshDb();
  const userId = (await upsertUser({ id: "timer-user", name: "Sam", email: null, slackId: null })).id;
  const server = await createServer(userId, "timer-server", { host: "127.0.0.1", port: 1 });
  mock = await startMockSsh({
    authorizedKeys: [server.publicKey],
    handler: async (_command, stdin) => {
      const script = stdin.toString();
      if (script.includes("journalctl") && script.includes("egg-job-run-")) return { code: 0, stdout: `CAPABILITY|true\nMARKERS|true\n${journal}\n` };
      return { code: 0, stdout: "uid=0\nhome=/root\n" };
    },
  });
  await ctx.db.update(schema.servers)
    .set({ port: mock.port, hostKeyFingerprint: mock.hostKeyFingerprint, status: "connected" })
    .where(eq(schema.servers.id, server.id));
  const project = await createProject(userId, {
    serverId: server.id, name: "Timer", repoUrl: "https://github.com/example/timer", runtime: "node", startCommand: "node server.js", port: 3061,
  });
  projectId = project.id;
  await setNotifications(userId, projectId, { url: "https://discord.com/api/webhooks/123456789012345678/abc_DEF-123", on: "all" });
  await ctx.db.insert(schema.scheduledJobs).values({
    id: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0", projectId, name: "Nightly", schedule: "0 2 * * *", command: "backup.sh",
    steps: "[]", timeZone: "UTC", enabled: true, createdAt: new Date(), updatedAt: new Date(),
  });
});

afterAll(async () => {
  await mock.stop();
  await ctx.cleanup();
});

beforeEach(async () => {
  await ctx.db.delete(schema.alertEvents);
  await ctx.db.delete(schema.scheduledJobRuns);
});

it("alerts for a timer run that failed without anyone opening the job", async () => {
  journal = failedRun(1, Date.now() + 1_000);
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 204 }));
  try {
    await runMonitorPass(fail);
    expect((await jobAlerts()).map((a) => a.projectId)).toEqual([projectId]);
    expect(spy).toHaveBeenCalledTimes(1);
  } finally {
    spy.mockRestore();
  }
}, 30_000);

it("does not announce old failures found in the journal, however often it is read", async () => {
  journal = [failedRun(2, Date.now() - 3 * 86_400_000), failedRun(3, Date.now() - 2 * 86_400_000)].join("\n");
  await runMonitorPass(fail);
  const first = await runs();
  expect(first).toHaveLength(2);
  // More than the alert cooldown later.
  await runMonitorPass(fail, new Date(Date.now() + 2 * 3_600_000));
  expect(await jobAlerts()).toEqual([]);
  expect((await runs()).map((r) => r.updatedAt)).toEqual(first.map((r) => r.updatedAt));
}, 30_000);
