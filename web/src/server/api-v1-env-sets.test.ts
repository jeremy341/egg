import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Principal, Scope } from "@/server/api-tokens";
import { callEndpoint } from "@/server/api-v1";
import { ENV_SET_ENDPOINTS } from "@/server/api-v1-env-sets";
import { upsertUser } from "@/server/auth/session";
import { getDb, schema } from "@/server/db";
import { defaultEnvSetValuesForProject } from "@/server/env-sets";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let ownerId: string;
let outsiderId: string;
let projectId: string;

const principal = (userId: string, scopes: Scope[] = ["env:read", "env:write"]): Principal => ({ userId, tokenId: "test-token", scopes });
const call = (id: string, raw: unknown, p = principal(ownerId)) =>
  callEndpoint(p, ENV_SET_ENDPOINTS.find((entry) => entry.id === id)!, raw);

type EnvSet = { id: string; name: string; isDefault: boolean; env: { key: string; target: string }[] };
const create = async (name: string, extra: { default?: boolean } = {}) =>
  ((await call("create_env_set", { name, ...extra })) as { envSet: EnvSet }).envSet;
const list = async () => ((await call("list_env_sets", {})) as { envSets: EnvSet[] }).envSets;
const named = async (name: string) => (await list()).find((set) => set.name === name);
const deployed = async () => (await defaultEnvSetValuesForProject(projectId)).sort((a, b) => a.target.localeCompare(b.target));

beforeAll(async () => {
  ctx = await useFreshDb();
  ownerId = (await upsertUser({ id: "env-sets-owner", name: "Owner", email: null, slackId: null })).id;
  outsiderId = (await upsertUser({ id: "env-sets-outsider", name: "Outsider", email: null, slackId: null })).id;
  const serverId = (await createServer(ownerId, "env-sets-api")).id;
  projectId = (await createProject(ownerId, { serverId, name: "Env app", slug: "env-app", repoUrl: "https://github.com/sam/env-app.git", runtime: "node", port: 3811 })).id;
});

afterAll(async () => {
  await ctx.cleanup();
});

describe("shared environment sets over the API", () => {
  it("makes the first set the default, moves the default on request and refuses a taken name", async () => {
    expect(await create("Base")).toMatchObject({ name: "Base", isDefault: true, env: [] });
    expect(await create("Extra")).toMatchObject({ isDefault: false });
    await expect(create("Base")).rejects.toMatchObject({ status: 409 });
    await create("Primary", { default: true });
    expect((await list()).filter((set) => set.isDefault).map((set) => set.name)).toEqual(["Primary"]);
  });

  it("stores a value that reaches deployments of the default set and is never returned", async () => {
    const set = (await named("Primary"))!;
    expect(await call("set_env_set_var", { setId: set.id, key: "TOKEN", value: "s3cret-value" })).toEqual({ env: { key: "TOKEN", target: "all" } });
    await call("set_env_set_var", { setId: set.id, key: "TOKEN", value: "preview-value", target: "preview" });

    expect(await deployed()).toEqual([
      { key: "TOKEN", target: "all", value: "s3cret-value" },
      { key: "TOKEN", target: "preview", value: "preview-value" },
    ]);
    const answers = JSON.stringify([await call("list_env_set_vars", { setId: set.id }), await list()]);
    expect(answers).toContain("TOKEN");
    expect(answers).not.toContain("s3cret-value");
    expect(answers).not.toContain("preview-value");
  });

  it("removes only the named target of a variable", async () => {
    const set = (await named("Primary"))!;
    await call("delete_env_set_var", { setId: set.id, key: "TOKEN", target: "preview" });
    expect(await deployed()).toEqual([{ key: "TOKEN", target: "all", value: "s3cret-value" }]);
  });

  it("renames a set, can leave the account without a default, and needs something to change", async () => {
    const set = (await named("Primary"))!;
    await expect(call("update_env_set", { setId: set.id })).rejects.toMatchObject({ status: 400 });
    expect(await call("update_env_set", { setId: set.id, name: "Main" })).toMatchObject({ envSet: { name: "Main", isDefault: true, env: [{ key: "TOKEN", target: "all" }] } });
    expect(await call("update_env_set", { setId: set.id, default: false })).toMatchObject({ envSet: { isDefault: false } });
    expect(await deployed()).toEqual([]);
  });

  it("keeps another account's token away from the set", async () => {
    const set = (await named("Main"))!;
    const stranger = principal(outsiderId);
    for (const [id, raw] of [
      ["list_env_set_vars", { setId: set.id }],
      ["update_env_set", { setId: set.id, name: "Taken over" }],
      ["set_env_set_var", { setId: set.id, key: "TOKEN", value: "other" }],
      ["delete_env_set_var", { setId: set.id, key: "TOKEN" }],
      ["delete_env_set", { setId: set.id, confirmName: "Main" }],
    ] as const) {
      await expect(call(id, raw, stranger), id).rejects.toMatchObject({ status: 404 });
    }
    expect((await named("Main"))!.env).toEqual([{ key: "TOKEN", target: "all" }]);
  });

  it("deletes a set only when its exact name is confirmed", async () => {
    const set = (await named("Main"))!;
    await expect(call("delete_env_set", { setId: set.id, confirmName: "main" })).rejects.toMatchObject({ status: 400 });
    expect(await named("Main")).toBeDefined();
    expect(await call("delete_env_set", { setId: set.id, confirmName: "Main" })).toEqual({ deleted: true, setId: set.id });
    expect(await named("Main")).toBeUndefined();
  });
});

describe("the activity record of an API change", () => {
  it("marks each environment change as made through the API", async () => {
    const set = await create("Audited");
    await call("set_env_set_var", { setId: set.id, key: "AUDIT", value: "v" });
    await call("delete_env_set_var", { setId: set.id, key: "AUDIT" });

    const rows = await (await getDb()).select().from(schema.auditLog).where(eq(schema.auditLog.target, set.id));
    expect(rows.map((row) => row.action).sort()).toEqual(["env.sets.create", "env.sets.variables.delete", "env.sets.variables.set"]);
    for (const row of rows) expect(JSON.parse(row.meta!)).toMatchObject({ via: "api", token: "test-token" });
  });
});
