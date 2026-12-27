import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { runRollbackJob, type PipelineDeps } from "@/server/deploy/pipeline";
import { createProject, enqueueDeployment, rollback } from "@/server/projects";
import { deploymentView } from "@/server/queries";
import { createServer } from "@/server/servers";
import type { NestSession } from "@/server/ssh/connection";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;

beforeAll(async () => {
  ctx = await useFreshDb();
});

afterAll(async () => {
  await ctx.cleanup();
});

/** Run a rollback against a container on which every command succeeds. Returns the scripts it ran. */
async function rollBack(deploymentId: string) {
  const scripts: string[] = [];
  const session = {
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    script: async (script: string) => {
      scripts.push(script);
      return { code: 0, stdout: "", stderr: "" };
    },
    close: () => {},
  } as unknown as NestSession;
  await runRollbackJob(deploymentId, { connect: async () => session } as unknown as PipelineDeps);
  return scripts;
}

describe("rolling back a container release", () => {
  it("publishes every port the deploy published", async () => {
    const userId = (await upsertUser({ id: "u1", name: "Sam", email: null, slackId: null })).id;
    const server = await createServer(userId, "sam-r");
    const created = await createProject(userId, {
      serverId: server.id,
      name: "Game",
      repoUrl: "https://github.com/example/game",
      runtime: "node",
      deploymentMode: "dockerfile",
      dockerfilePath: "Dockerfile",
      containerPort: 8080,
      port: 3300,
    });
    await ctx.db.update(schema.projects).set({
      servicePorts: JSON.stringify([
        { containerPort: 8080, servicePort: 3300, protocol: "TCP" },
        { containerPort: 9000, servicePort: 3301, protocol: "UDP" },
      ]),
    }).where(eq(schema.projects.id, created.id));
    const project = (await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, created.id)).get())!;
    const dep = await enqueueDeployment(
      project,
      { env: "production", source: "rollback", branch: "main", triggeredBy: userId, port: project.port },
      "rollback"
    );

    const scripts = await rollBack(dep.id);
    expect((await ctx.db.select().from(schema.deployments).where(eq(schema.deployments.id, dep.id)).get())!.switchStartedAt).not.toBeNull();
    const create = scripts.find((s) => s.includes("'docker' 'create'"));
    expect(create).toContain("'-p' '127.0.0.1:3300:8080'");
    expect(create).toContain("'-p' '127.0.0.1:3301:9000/udp'");
  });
});

describe("rolling back after the project's ports changed", () => {
  const ports = (containerPort: number, extra: number) => JSON.stringify([
    { containerPort, servicePort: 3500, protocol: "TCP" },
    { containerPort: extra, servicePort: extra, protocol: "TCP" },
  ]);

  it.each([
    ["fails", "u3", "lee-r"],
    ["cannot finish", "u5", "kim-r"],
  ])("runs the old release, and the restored one, with their own ports, when the health check %s", async (how, id, nest) => {
    const userId = (await upsertUser({ id, name: "Lee", email: null, slackId: null })).id;
    const server = await createServer(userId, nest);
    const created = await createProject(userId, {
      serverId: server.id,
      name: "Ports",
      repoUrl: "https://github.com/example/ports",
      runtime: "node",
      deploymentMode: "dockerfile",
      dockerfilePath: "Dockerfile",
      containerPort: 7000,
      port: 3500,
    });
    const at = (containerPort: number, extra: number) => JSON.stringify({ containerPort, servicePorts: ports(containerPort, extra) });
    const ready = async (releaseId: string, releasePorts: string | null, isCurrent: boolean) => {
      const id = crypto.randomUUID();
      await ctx.db.insert(schema.deployments).values({
        id, projectId: created.id, env: "production", state: "ready", source: "manual", branch: "main",
        port: 3500, releaseId, releasePorts, isCurrent, composeService: "", createdAt: new Date(),
      });
      return id;
    };
    const old = await ready("aaaaaaaa-0000-4000-8000-000000000001", at(8080, 9001), false);
    await ready("bbbbbbbb-0000-4000-8000-000000000002", at(8181, 9002), true);
    await ctx.db.update(schema.projects).set({ containerPort: 7000, servicePorts: ports(7000, 9003) })
      .where(eq(schema.projects.id, created.id));

    const dep = await rollback(userId, old);
    let creates = 0;
    const scripts: string[] = [];
    const session = {
      // No unit file yet, so the live release is put back as a container.
      exec: async (command: string) => {
        // The release was deployed with a value the project no longer has.
        if (command.startsWith("if [ -f ")) return { code: 0, stdout: 'API_KEY="rotated-away-value"\n', stderr: "" };
        return { code: command.startsWith("cat ") ? 1 : 0, stdout: "", stderr: "" };
      },
      script: async (script: string, options?: { onLine?: (line: string, stream: string) => void }) => {
        scripts.push(script);
        options?.onLine?.("starting with rotated-away-value", "stdout");
        if (script.includes("'docker' 'create'")) creates += 1;
        // The older release does not answer its health check, so the live one is put back.
        const unhealthy = creates === 1 && script.includes("deadline=");
        if (unhealthy && how === "cannot finish") throw new Error("The SSH connection was lost.");
        return { code: unhealthy ? 1 : 0, stdout: "", stderr: "" };
      },
      close: () => {},
    } as unknown as NestSession;
    await runRollbackJob(dep.id, { connect: async () => session, healthTimeoutSeconds: 1 } as unknown as PipelineDeps);

    const [target, restored] = scripts.filter((s) => s.includes("'docker' 'create'"));
    expect(target).toContain("'-p' '127.0.0.1:3500:8080'");
    expect(target).toContain("'-p' '127.0.0.1:9001:9001'");
    expect(restored).toContain("'-p' '127.0.0.1:3500:8181'");
    expect(restored).toContain("'-p' '127.0.0.1:9002:9002'");
    const logged = await ctx.db.select().from(schema.deploymentLogs).where(eq(schema.deploymentLogs.deploymentId, dep.id));
    expect(logged.some((l) => l.message.includes("starting with ***"))).toBe(true);
    expect(logged.map((l) => l.message).join("\n")).not.toContain("rotated-away-value");
  });
});

describe("re-applying the live release", () => {
  it("is refused until a later deploy left the server in doubt", async () => {
    const userId = (await upsertUser({ id: "u4", name: "Ren", email: null, slackId: null })).id;
    const server = await createServer(userId, "ren-r");
    const project = await createProject(userId, { serverId: server.id, name: "Again", repoUrl: "https://github.com/example/again", runtime: "node", port: 3600 });
    const row = async (state: "ready" | "error", isCurrent: boolean, at: number, activationStartedAt: Date | null) => {
      const id = crypto.randomUUID();
      await ctx.db.insert(schema.deployments).values({
        id, projectId: project.id, env: "production", state, source: "manual", branch: "main",
        port: 3600, releaseId: crypto.randomUUID(), isCurrent, createdAt: new Date(at), activationStartedAt,
      });
      return id;
    };
    const live = await row("ready", true, Date.now() - 60_000, new Date());
    await expect(rollback(userId, live)).rejects.toMatchObject({ status: 409 });
    await row("error", false, Date.now() - 30_000, null); // failed to build: the server is untouched
    await expect(rollback(userId, live)).rejects.toMatchObject({ status: 409 });
    expect((await deploymentView(userId, live)).deployment.canReapply).toBe(false);

    await row("error", false, Date.now() - 10_000, new Date());
    expect((await deploymentView(userId, live)).deployment.canReapply).toBe(true);
    expect((await rollback(userId, live)).source).toBe("rollback");
  });
});

describe("marking the live release", () => {
  it("keeps the previous release marked when marking the new one fails", async () => {
    const userId = (await upsertUser({ id: "u2", name: "Kim", email: null, slackId: null })).id;
    const server = await createServer(userId, "kim-r");
    const project = await createProject(userId, {
      serverId: server.id,
      name: "Site",
      repoUrl: "https://github.com/example/site",
      runtime: "node",
      port: 3400,
    });
    const queue = (source: "manual" | "rollback", jobType: "deploy" | "rollback") => enqueueDeployment(
      project,
      { env: "production", source, branch: "main", triggeredBy: userId, port: project.port },
      jobType
    );
    const live = await queue("manual", "deploy");
    await ctx.db.update(schema.deployments).set({ state: "ready", isCurrent: true }).where(eq(schema.deployments.id, live.id));
    const dep = await queue("rollback", "rollback");

    await ctx.db.run(sql.raw(
      "CREATE TRIGGER egg_test_lock BEFORE UPDATE OF is_current ON deployments WHEN new.is_current = 1 BEGIN SELECT RAISE(ABORT, 'database is locked'); END"
    ));
    try {
      await rollBack(dep.id);
    } finally {
      await ctx.db.run(sql`DROP TRIGGER egg_test_lock`);
    }

    const current = await ctx.db.select().from(schema.deployments)
      .where(eq(schema.deployments.projectId, project.id));
    // Without a current release the next deploy has nothing to revert to.
    expect(current.filter((d) => d.isCurrent).map((d) => d.id)).toEqual([live.id]);
  });
});
