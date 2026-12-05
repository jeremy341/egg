import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { upsertUser } from "@/server/auth/session";
import { open } from "@/server/crypto";
import { schema } from "@/server/db";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { createEnvSet, defaultEnvSetValuesForProject, setEnvSetVar } from "@/server/env-sets";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
let projectId: string;

beforeAll(async () => {
  ctx = await useFreshDb();
  const user = await upsertUser({ id: "env-set-union-user", name: "Sam", email: null, slackId: null });
  userId = user.id;
  const server = await createServer(userId, "env-set-union");
  projectId = (
    await createProject(userId, {
      name: "Env set consumer",
      slug: "env-set-consumer",
      serverId: server.id,
      repoUrl: "https://github.com/sam/env-set-consumer.git",
      runtime: "node",
      port: 3000,
    })
  ).id;
});

afterAll(async () => ctx.cleanup());

describe("account environment set consolidation", () => {
  it("stores shared values in main's table and exposes them to deployments", async () => {
    const set = await createEnvSet(userId, { name: "Production", default: true });
    await setEnvSetVar(userId, set.id, { key: "DEPLOY_SECRET", value: "private-value", target: "production" });

    const storedSet = await ctx.db.select().from(schema.sharedEnvSets).where(eq(schema.sharedEnvSets.id, set.id)).get();
    expect(storedSet).toMatchObject({ userId, name: "Production", isDefault: true });

    const storedValue = await ctx.db
      .select()
      .from(schema.sharedEnvVars)
      .where(eq(schema.sharedEnvVars.setId, set.id))
      .get();
    expect(storedValue?.valueEnc).not.toContain("private-value");
    expect(open(storedValue!.valueEnc, `shared-env:${set.id}:DEPLOY_SECRET:production`)).toBe("private-value");

    await expect(defaultEnvSetValuesForProject(projectId)).resolves.toContainEqual({
      key: "DEPLOY_SECRET",
      target: "production",
      value: "private-value",
    });
  });
});
