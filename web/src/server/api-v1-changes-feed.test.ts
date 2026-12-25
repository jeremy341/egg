import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Principal, Scope } from "@/server/api-tokens";
import { ENDPOINTS, apiDeployBranch, callEndpoint } from "@/server/api-v1";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { addDomain, removeDomain } from "@/server/domains";
import { cancelDeployment, createProject, deleteEnvVar, deployBranch, listEnvVars, redeploy, replaceEnvVars, rollback, setEnvVar } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let me: { id: string };
let other: { id: string };
let projectId: string;
let theirProjectId: string;
let deploymentId: string;
let myServerId: string;

const foundEndpoint = () => {
  const endpoint = ENDPOINTS.find((candidate) => candidate.id === "get_changes");
  expect(endpoint, "get_changes should be registered in ENDPOINTS").toBeDefined();
  return endpoint!;
};

const principal = (userId: string, scopes: Scope[] = ["activity:read"]): Principal => ({
  userId,
  tokenId: "changes-test-token",
  scopes,
});

type Change = {
  time: string;
  kind: string;
  actor: string;
  summary: string;
  deploymentId?: string;
};
type Page = { items: Change[]; nextCursor: string | null };

const run = async (
  input: Record<string, unknown> = {},
  userId = me.id,
  scopes: Scope[] = ["activity:read"]
) => (await callEndpoint(principal(userId, scopes), foundEndpoint(), { projectId, ...input })) as Page;

async function row(
  userId: string,
  action: string,
  target: string | null,
  at: Date,
  meta: Record<string, unknown> = {}
) {
  await ctx.db.insert(schema.auditLog).values({ userId, action, target, at, meta: JSON.stringify(meta) });
}

async function clearAuditRows() {
  await ctx.db.delete(schema.auditLog);
}

beforeAll(async () => {
  ctx = await useFreshDb();
  me = await upsertUser({ id: "changes-1", name: "Sam", email: null, slackId: null });
  other = await upsertUser({ id: "changes-2", name: "Kim", email: null, slackId: null });
  myServerId = (await createServer(me.id, "changes-sam")).id;
  const theirServerId = (await createServer(other.id, "changes-kim")).id;
  const projectInput = { repoUrl: "https://github.com/sam/app.git", runtime: "node" as const };
  projectId = (
    await createProject(me.id, { ...projectInput, serverId: myServerId, name: "App", slug: "app", port: 3000 })
  ).id;
  theirProjectId = (
    await createProject(other.id, { ...projectInput, serverId: theirServerId, name: "Theirs", slug: "theirs", port: 3001 })
  ).id;
  deploymentId = (await deployBranch(me.id, projectId)).id;

  await ctx.db.delete(schema.auditLog);
  const base = Date.now() - 60_000;
  await row(me.id, "project.update", projectId, new Date(base + 4_000), { fields: "port" });
  await row(me.id, "env.set", projectId, new Date(base + 3_000), {
    name: "DATABASE_URL\nINJECTED",
    target: "production",
    value: "RAW_ENV_VALUE_SHOULD_NEVER_APPEAR",
  });
  await row(me.id, "deploy.rollback", projectId, new Date(base + 2_000), { deploymentId, sha: "abc123" });
  await row(me.id, "unknown.noop", projectId, new Date(base + 1_000));
  // A malformed cross-project target must not bleed into this project's feed.
  await row(me.id, "project.update", theirProjectId, new Date(base + 5_000), { fields: "name" });
});

afterAll(async () => {
  await ctx.cleanup();
});

describe("the project changes feed endpoint", () => {
  it("is a project-scoped read endpoint using activity:read", () => {
    const endpoint = foundEndpoint();
    expect(endpoint).toMatchObject({
      method: "GET",
      path: "/projects/{projectId}/changes",
      scope: "activity:read",
      bucket: "read",
      tag: "Activity",
      readOnly: true,
      destructive: false,
    });
  });

  it("returns only change kinds, newest first, for the requested project", async () => {
    const page = await run();
    expect(page.items.map((item) => item.kind)).toEqual(["projects", "projects", "deployments"]);
    expect(page.items.map((item) => item.actor)).toEqual(["Sam", "Sam", "Sam"]);
    expect(page.items.map((item) => item.summary).join(" ")).not.toContain("Theirs");
    expect(page.items.map((item) => item.time)).toEqual([...page.items.map((item) => item.time)].sort().reverse());
  });

  it("includes environment key names without returning environment values", async () => {
    const page = await run();
    const env = page.items.find((item) => item.summary.includes("DATABASE_URL"));
    expect(env).toBeDefined();
    expect(JSON.stringify(env)).not.toContain("RAW_ENV_VALUE_SHOULD_NEVER_APPEAR");
    expect(env).not.toHaveProperty("value");
  });

  it("keeps summaries on one line", async () => {
    const page = await run();
    expect(page.items.every((item) => !/[\r\n]/.test(item.summary))).toBe(true);
  });

  it("includes the deployment id written by API deploys", async () => {
    await clearAuditRows();
    const deployed = await apiDeployBranch(principal(me.id, ["deployments:write"]), projectId);
    const page = await run();
    expect(page.items[0]).toMatchObject({ kind: "deployments", deploymentId: deployed.deployment.id });
  });

  it("includes the deployment id written by redeploy, cancel and rollback", async () => {
    await clearAuditRows();
    await redeploy(me.id, deploymentId);
    let page = await run();
    expect(page.items[0]).toMatchObject({ kind: "deployments", deploymentId });

    const queued = await deployBranch(me.id, projectId);
    await clearAuditRows();
    await cancelDeployment(me.id, queued.id);
    page = await run();
    expect(page.items[0]).toMatchObject({ kind: "deployments", deploymentId: queued.id });

    await ctx.db.update(schema.deployments)
      .set({ state: "ready", isCurrent: false })
      .where(eq(schema.deployments.id, deploymentId));
    await clearAuditRows();
    await rollback(me.id, deploymentId);
    page = await run();
    expect(page.items[0]).toMatchObject({ kind: "deployments", deploymentId });
  });

  it("includes lifecycle events with their deployment id", async () => {
    await clearAuditRows();
    const actions = ["deployment.start", "deployment.stop", "deployment.restart", "deployment.scale"];
    for (const [index, action] of actions.entries()) {
      await row(me.id, action, projectId, new Date(Date.now() + index), { deploymentId });
    }
    await row(me.id, "project.restart", projectId, new Date(Date.now() + 10), { deploymentId });
    const page = await run();
    expect(page.items.filter((item) => item.kind === "deployments")).toHaveLength(actions.length);
    expect(page.items.filter((item) => item.kind === "deployments").every((item) => item.deploymentId === deploymentId)).toBe(true);
    expect(page.items.find((item) => item.kind === "projects")).toMatchObject({ deploymentId });
  });

  it("includes project-linked domain removals", async () => {
    await ctx.db.update(schema.servers)
      .set({ status: "connected", hostKeyFingerprint: "SHA256:test-fixture" })
      .where(eq(schema.servers.id, myServerId));
    const { domain } = await addDomain(me.id, {
      serverId: myServerId,
      projectId,
      domain: "changes.example.test",
      port: 3000,
    });
    await clearAuditRows();
    await removeDomain(me.id, domain.id);
    const page = await run();
    expect(page.items).toMatchObject([{ kind: "domains" }]);
    expect(page.items[0].summary).toContain("changes.example.test");
  });

  it("includes removed and replaced environment key names without values", async () => {
    await setEnvVar(me.id, projectId, { key: "REMOVED_KEY", value: "private-remove-value", target: "production" });
    const [removed] = await listEnvVars(me.id, projectId);
    await clearAuditRows();
    await deleteEnvVar(me.id, projectId, removed.id);
    let page = await run();
    expect(page.items[0].summary).toContain("REMOVED_KEY");
    expect(JSON.stringify(page.items)).not.toContain("private-remove-value");

    await setEnvVar(me.id, projectId, { key: "OLD_KEY", value: "private-old-value", target: "all" });
    await clearAuditRows();
    await replaceEnvVars(me.id, projectId, [
      { key: "NEW_KEY", value: "private-new-value", target: "all" },
    ]);
    page = await run();
    expect(page.items[0].summary).toContain("OLD_KEY");
    expect(page.items[0].summary).toContain("NEW_KEY");
    expect(JSON.stringify(page.items)).not.toContain("private-new-value");
  });

  it("shows key names from shared environment replacement audit rows", async () => {
    await clearAuditRows();
    await row(me.id, "env.sets.variables.replace", projectId, new Date(), {
      name: "Shared defaults",
      keys: "SHARED_OLD, SHARED_NEW",
      count: 1,
      deleted: 1,
    });
    const page = await run();
    expect(page.items[0].summary).toContain("SHARED_OLD");
    expect(page.items[0].summary).toContain("SHARED_NEW");
  });

  it("pages newest-first changes with a bounded limit and cursor", async () => {
    await clearAuditRows();
    const base = Date.now() - 60_000;
    await row(me.id, "project.update", projectId, new Date(base + 4_000), { fields: "port" });
    await row(me.id, "env.set", projectId, new Date(base + 3_000), {
      name: "DATABASE_URL\nINJECTED",
      target: "production",
      value: "RAW_ENV_VALUE_SHOULD_NEVER_APPEAR",
    });
    await row(me.id, "deploy.rollback", projectId, new Date(base + 2_000), { deploymentId, sha: "abc123" });
    const first = await run({ limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toMatch(/^\d{1,15}\.\d{1,12}$/);

    const second = await run({ limit: 2, cursor: first.nextCursor });
    expect(second.items).toHaveLength(1);
    expect(second.items[0].kind).toBe("deployments");
    expect(second.nextCursor).toBeNull();
  });

  it("returns 404 when the caller does not own the requested project", async () => {
    await expect(
      callEndpoint(principal(me.id), foundEndpoint(), { projectId: theirProjectId })
    ).rejects.toMatchObject({ status: 404 });
  });

  it("reads changes of an app with more releases than one statement can name", async () => {
    await clearAuditRows();
    // SQLite takes 32,766 bound values per statement, and releases are never pruned.
    for (let start = 0; start < 33_000; start += 1000) {
      await ctx.db.insert(schema.deployments).values(
        Array.from({ length: 1000 }, (_, i) => ({
          id: `long-${start + i}`, projectId, env: "production" as const, state: "ready" as const,
          source: "manual" as const, branch: "main", port: 3000, releaseId: `long-release-${start + i}`, createdAt: new Date(start + i),
        }))
      );
    }
    const base = Date.now() - 60_000;
    await row(me.id, "deploy.rollback", "long-0", new Date(base + 1_000));
    await row(me.id, "deploy.rollback", projectId, new Date(base + 2_000), { deploymentId: "long-32999" });
    await row(me.id, "deploy.rollback", theirProjectId, new Date(base + 3_000), { deploymentId: "long-1" });
    const page = await run();
    expect(page.items.map((item) => item.deploymentId)).toEqual(["long-32999", "long-0"]);
  }, 120_000);
});
