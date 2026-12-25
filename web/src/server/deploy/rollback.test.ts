import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { runRollbackJob, type PipelineDeps } from "@/server/deploy/pipeline";
import { createProject, enqueueDeployment } from "@/server/projects";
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
    const create = scripts.find((s) => s.includes("'docker' 'create'"));
    expect(create).toContain("'-p' '127.0.0.1:3300:8080'");
    expect(create).toContain("'-p' '127.0.0.1:3301:9000/udp'");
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
