import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { upsertUser } from "@/server/auth/session";
import { getDb, schema } from "@/server/db";
import { createProject, getProjectForUser, listProjects, revealEnvVar, setEnvVar, updateProject } from "@/server/projects";
import { createRule, listRules } from "@/server/alert-rules";
import { listTrashedProjects, purgeExpiredTrash, restoreTrashedProject, trashProject, TRASH_KEEP_MS } from "@/server/project-trash";
import { createServer, deleteServer } from "@/server/servers";
import { createOrganization, leaveOrganization, removeOrgMember } from "@/server/organizations";
import { useFreshDb } from "@/server/test/db";

// Session auth is replaced; the routes and the real database stay intact.
const auth = vi.hoisted(() => ({ user: "" as string }));
vi.mock("@/server/http", async (orig) => ({
  ...(await orig<typeof import("@/server/http")>()),
  authed: async () => ({ id: auth.user }),
}));

import { DELETE, PATCH } from "@/app/api/projects/[id]/route";
import { GET as listTrashRoute } from "@/app/api/projects/trash/route";
import { POST as restoreRoute } from "@/app/api/projects/trash/[trashId]/restore/route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
let serverId: string;
let port = 3700;

const base = {
  repoUrl: "https://github.com/example/demo",
  runtime: "node" as const,
  startCommand: "node server.js",
};

async function newProject(name: string) {
  return createProject(userId, { ...base, serverId, name, port: port++ });
}

beforeAll(async () => {
  ctx = await useFreshDb();
  userId = (await upsertUser({ id: "trash-owner", name: "Trash Owner", email: null, slackId: null })).id;
  serverId = (await createServer(userId, "trash-server")).id;
  auth.user = userId;
});

afterAll(async () => {
  await ctx.cleanup();
});

describe("deletion protection", () => {
  it("refuses to delete a protected app until the switch is turned off", async () => {
    const project = await newProject("guarded");
    const req = (body: unknown) =>
      new NextRequest(`http://localhost:3000/api/projects/${project.id}`, {
        method: "PATCH",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
      });
    const patch = await PATCH(req({ deletionProtected: true }), { params: Promise.resolve({ id: project.id }) });
    expect(patch.status).toBe(200);
    expect((await getProjectForUser(userId, project.id)).deletionProtected).toBe(true);

    const refused = await DELETE(
      new NextRequest(`http://localhost:3000/api/projects/${project.id}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: project.id }) }
    );
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("deletion_protected");
    // Still there, and still live.
    expect((await getProjectForUser(userId, project.id)).id).toBe(project.id);

    await updateProject(userId, project.id, { deletionProtected: false });
    await trashProject(userId, project.id);
    expect((await listProjects(userId)).map((p) => p.id)).not.toContain(project.id);
  });

  it("refuses the trash directly while protected, without moving anything", async () => {
    const project = await newProject("guarded-direct");
    await updateProject(userId, project.id, { deletionProtected: true });
    await expect(trashProject(userId, project.id)).rejects.toMatchObject({ status: 409 });
    expect((await listTrashedProjects(userId)).map((t) => t.projectId)).not.toContain(project.id);
  });
});

describe("project trash", () => {
  it("moves a deleted app to the trash and restores it with its data", async () => {
    const project = await newProject("keeper");
    await setEnvVar(userId, project.id, { key: "API_TOKEN", value: "s3cret", target: "all" });
    await createRule(userId, project.id, { metric: "cpu_percent", comparison: "above", threshold: 80, durationMinutes: 5 });

    await trashProject(userId, project.id);
    expect((await listProjects(userId)).map((p) => p.id)).not.toContain(project.id);
    const trashed = (await listTrashedProjects(userId)).find((t) => t.projectId === project.id);
    expect(trashed?.name).toBe("keeper");
    expect(trashed!.purgeAt.getTime() - trashed!.deletedAt.getTime()).toBe(TRASH_KEEP_MS);

    const restored = await restoreTrashedProject(userId, project.id);
    expect(restored.id).toBe(project.id);
    expect(restored.name).toBe("keeper");
    expect((await getProjectForUser(userId, project.id)).name).toBe("keeper");
    // The env var was sealed with the project's id, so it still reveals after the round trip.
    expect(await revealEnvVar(project.id, "API_TOKEN", "all")).toBe("s3cret");
    expect((await listRules(userId, project.id)).map((r) => r.threshold)).toEqual([80]);
    expect((await listTrashedProjects(userId)).map((t) => t.projectId)).not.toContain(project.id);
  });

  it("restores through the route, and the trash list shows the app", async () => {
    const project = await newProject("route-restore");
    await trashProject(userId, project.id);

    const list = await listTrashRoute(new NextRequest("http://localhost:3000/api/projects/trash"), {} as never);
    const listed = (await list.json()) as { projects: { projectId: string }[] };
    expect(listed.projects.map((p) => p.projectId)).toContain(project.id);

    const res = await restoreRoute(
      new NextRequest(`http://localhost:3000/api/projects/trash/${project.id}/restore`, { method: "POST" }),
      { params: Promise.resolve({ trashId: project.id }) }
    );
    expect(res.status).toBe(200);
    expect((await getProjectForUser(userId, project.id)).id).toBe(project.id);
  });

  it("restores an app with more deployments than one statement can carry", async () => {
    const project = await newProject("long-history");
    const db = await getDb();
    // SQLite takes 32,766 values per statement, which is about 1,400 deployment rows.
    for (let start = 0; start < 1500; start += 500) {
      await db.insert(schema.deployments).values(
        Array.from({ length: 500 }, (_, i) => ({
          id: `history-${start + i}`, projectId: project.id, env: "production" as const, state: "ready" as const,
          source: "manual" as const, branch: "main", port: project.port, releaseId: `release-${start + i}`,
          createdAt: new Date(start + i),
        }))
      );
    }
    await trashProject(userId, project.id);
    await restoreTrashedProject(userId, project.id);
    expect(await db.$count(schema.deployments, eq(schema.deployments.projectId, project.id))).toBe(1500);
  }, 120_000);

  it("refuses a restore when another app has taken the same name on the server", async () => {
    const original = await newProject("clash");
    await trashProject(userId, original.id);
    // The same slug is free again, so a new app may take it.
    await newProject("clash");
    await expect(restoreTrashedProject(userId, original.id)).rejects.toMatchObject({ status: 409 });
    expect((await listTrashedProjects(userId)).map((t) => t.projectId)).toContain(original.id);
  });

  it("does not let another user restore or see the trash", async () => {
    const project = await newProject("private-trash");
    await trashProject(userId, project.id);
    const otherId = (await upsertUser({ id: "trash-other", name: "Other", email: null, slackId: null })).id;
    expect(await listTrashedProjects(otherId)).toEqual([]);
    await expect(restoreTrashedProject(otherId, project.id)).rejects.toMatchObject({ status: 404 });
  });

  it("the cleanup job removes trash after 30 days and keeps newer trash", async () => {
    const old = await newProject("old-trash");
    const fresh = await newProject("fresh-trash");
    const longAgo = new Date(Date.now() - TRASH_KEEP_MS - 60_000);
    await trashProject(userId, old.id, longAgo);
    await trashProject(userId, fresh.id);

    const purged = await purgeExpiredTrash(new Date());
    expect(purged).toBe(1);
    const db = await getDb();
    expect(await db.select().from(schema.projectTrash).where(eq(schema.projectTrash.projectId, old.id)).get()).toBeUndefined();
    expect(await db.select().from(schema.projectTrash).where(eq(schema.projectTrash.projectId, fresh.id)).get()).toBeDefined();
    await expect(restoreTrashedProject(userId, old.id)).rejects.toMatchObject({ status: 404 });
  });
});

describe("restoring configuration", () => {
  const now = new Date("2026-12-01T00:00:00Z");

  it("brings back the settings and links the delete removed", async () => {
    const db = await getDb();
    const friend = (await upsertUser({ id: "trash-friend", name: "Friend", email: null, slackId: null })).id;
    const leaver = (await upsertUser({ id: "trash-leaver", name: "Leaver", email: null, slackId: null })).id;
    const project = await newProject("configured");
    const projectId = project.id;
    const stamps = { createdAt: now, updatedAt: now };
    await db.insert(schema.projectMembers).values([
      { projectId, userId: friend, role: "admin", createdAt: now },
      { projectId, userId: leaver, role: "viewer", createdAt: now },
    ]);
    await db.insert(schema.projectResourceLimits).values({ projectId, memoryLimitMb: 256, updatedAt: now });
    await db.insert(schema.analyticsSettings).values({ projectId, events: true, updatedAt: now });
    await db.insert(schema.projectStatistics).values({ projectId, buildTime: true, updatedAt: now });
    await db.insert(schema.projectRegistryCredentials).values({ id: "kept-login", projectId, registry: "ghcr.io", username: "me", secretEnc: "sealed", ...stamps });
    await db.insert(schema.sshKeys).values({ id: "kept-key", userId, projectId, kind: "git_key", name: "key", publicKey: "pub", privateKeyEnc: "sealed", fingerprint: "fp", createdAt: now });
    await db.insert(schema.webhooks).values({ id: "kept-hook", userId, projectId, url: "https://example.com/h", secretEnc: "sealed", events: "[]", ...stamps });
    await db.insert(schema.notificationDestinations).values({ id: "kept-destination", userId, name: "d", kind: "webhook", targetEnc: "sealed", host: "example.com", ...stamps });
    await db.insert(schema.projectNotificationRoutes).values({ id: "kept-route", projectId, destinationId: "kept-destination", events: "[]", ...stamps });
    await db.insert(schema.statusPageCollections).values({ id: "kept-page", userId, name: "page", ...stamps });
    await db.insert(schema.statusPageCollectionMembers).values({ collectionId: "kept-page", projectId, position: 3 });
    await db.insert(schema.graftGreenhouseWorkspaces).values({ id: "kept-space", userId, projectId, title: "t", goal: "g", ...stamps });
    await db.insert(schema.graftGreenhouseNotes).values({ id: "kept-note", workspaceId: "kept-space", authorId: userId, body: "b", createdAt: now });
    await db.insert(schema.databases).values({
      id: "kept-db", userId, serverId, projectId, name: "kept", engine: "postgres", version: "17",
      passwordEnc: "sealed", hostPort: 15999, envName: "DATABASE_URL", state: "running", ...stamps,
    });

    await trashProject(userId, projectId);
    // Someone who deletes their account meanwhile must not block the restore.
    await db.delete(schema.users).where(eq(schema.users.id, leaver));
    await restoreTrashedProject(userId, projectId);

    const mine = async (table: typeof schema.projectMembers | typeof schema.projectResourceLimits | typeof schema.analyticsSettings
      | typeof schema.projectStatistics | typeof schema.projectRegistryCredentials | typeof schema.sshKeys | typeof schema.webhooks
      | typeof schema.projectNotificationRoutes | typeof schema.statusPageCollectionMembers | typeof schema.graftGreenhouseWorkspaces
      | typeof schema.databases) => db.select().from(table).where(eq(table.projectId, projectId));
    expect(await mine(schema.projectMembers)).toMatchObject([{ userId: friend, role: "admin" }]);
    expect(await mine(schema.projectResourceLimits)).toMatchObject([{ memoryLimitMb: 256 }]);
    expect(await mine(schema.analyticsSettings)).toMatchObject([{ events: true }]);
    expect(await mine(schema.projectStatistics)).toMatchObject([{ buildTime: true }]);
    expect(await mine(schema.projectRegistryCredentials)).toMatchObject([{ id: "kept-login" }]);
    expect(await mine(schema.sshKeys)).toMatchObject([{ id: "kept-key" }]);
    expect(await mine(schema.webhooks)).toMatchObject([{ id: "kept-hook" }]);
    expect(await mine(schema.projectNotificationRoutes)).toMatchObject([{ id: "kept-route" }]);
    expect(await mine(schema.statusPageCollectionMembers)).toMatchObject([{ position: 3 }]);
    expect(await mine(schema.graftGreenhouseWorkspaces)).toMatchObject([{ id: "kept-space" }]);
    expect(await db.select().from(schema.graftGreenhouseNotes)).toMatchObject([{ id: "kept-note" }]);
    expect(await mine(schema.databases)).toMatchObject([{ id: "kept-db" }]);
  });

  it("restores as a personal app, without its old roles, once the owner has left the organization", async () => {
    const db = await getDb();
    const boss = (await upsertUser({ id: "trash-boss", name: "Boss", email: null, slackId: null })).id;
    const { id: orgId } = await createOrganization(boss, "Departed");
    await db.insert(schema.orgMembers).values({ orgId, userId, role: "member", createdAt: now });
    const project = await newProject("departed");
    await db.update(schema.projects).set({ orgId }).where(eq(schema.projects.id, project.id));
    await db.insert(schema.projectMembers).values({ projectId: project.id, userId: boss, role: "admin", createdAt: now });
    await trashProject(userId, project.id);
    await leaveOrganization(userId, orgId);

    expect((await restoreTrashedProject(userId, project.id)).orgId).toBeNull();
    expect(await db.select().from(schema.projectMembers).where(eq(schema.projectMembers.projectId, project.id))).toEqual([]);
  });

  it("does not give a role back to someone removed from the organization", async () => {
    const db = await getDb();
    const staff = (await upsertUser({ id: "trash-staff", name: "Staff", email: null, slackId: null })).id;
    const removed = (await upsertUser({ id: "trash-removed", name: "Removed", email: null, slackId: null })).id;
    const { id: orgId } = await createOrganization(userId, "Staffed");
    await db.insert(schema.orgMembers).values([
      { orgId, userId: staff, role: "member", createdAt: now },
      { orgId, userId: removed, role: "member", createdAt: now },
    ]);
    const project = await newProject("staffed");
    await db.update(schema.projects).set({ orgId }).where(eq(schema.projects.id, project.id));
    await db.insert(schema.projectMembers).values([
      { projectId: project.id, userId: staff, role: "member", createdAt: now },
      { projectId: project.id, userId: removed, role: "member", createdAt: now },
    ]);
    await trashProject(userId, project.id);
    await removeOrgMember(userId, orgId, removed);

    expect((await restoreTrashedProject(userId, project.id)).orgId).toBe(orgId);
    expect(await db.select().from(schema.projectMembers).where(eq(schema.projectMembers.projectId, project.id)))
      .toMatchObject([{ userId: staff }]);
  });

  it("restores without a registry login that was removed meanwhile", async () => {
    const db = await getDb();
    const project = await newProject("login-removed");
    await db.insert(schema.registryCredentials).values({ id: "gone-login", userId, host: "ghcr.io", usernameEnc: "u", passwordEnc: "p", createdAt: now, updatedAt: now });
    await db.update(schema.projects).set({ registryCredentialId: "gone-login" }).where(eq(schema.projects.id, project.id));
    await trashProject(userId, project.id);
    await db.delete(schema.registryCredentials).where(eq(schema.registryCredentials.id, "gone-login"));

    expect((await restoreTrashedProject(userId, project.id)).registryCredentialId).toBeNull();
  });

  it("refuses a restore onto a port a database now holds", async () => {
    const db = await getDb();
    const project = await newProject("port-taken");
    await trashProject(userId, project.id);
    await db.insert(schema.databases).values({
      id: "port-db", userId, serverId, name: "port-holder", engine: "redis", version: "7",
      passwordEnc: "sealed", hostPort: project.port, envName: "REDIS_URL", createdAt: now, updatedAt: now,
    });
    await expect(restoreTrashedProject(userId, project.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("port-holder") });
    expect((await listTrashedProjects(userId)).map((t) => t.projectId)).toContain(project.id);
  });

  it("refuses a restore while the account is being cleaned up", async () => {
    const db = await getDb();
    const project = await newProject("cleanup-blocked");
    await trashProject(userId, project.id);
    await db.insert(schema.cleanupJobs).values({
      id: "trash-cleanup", userId, scope: "account", state: "draining", requestedAt: now, notBefore: now, step: "draining", updatedAt: now,
    });
    await expect(restoreTrashedProject(userId, project.id)).rejects.toMatchObject({ status: 409, code: "cleanup_in_progress" });
    await db.delete(schema.cleanupJobs).where(eq(schema.cleanupJobs.id, "trash-cleanup"));
  });
});

describe("what a delete leaves behind", () => {
  async function owner(id: string) {
    userId = (await upsertUser({ id, name: id, email: null, slackId: null })).id;
    return (await createServer(userId, `${id}-srv`)).id;
  }
  const serverRow = async (id: string) => ctx.db.select().from(schema.servers).where(eq(schema.servers.id, id)).get();

  it("keeps a server that only trashed apps use, until they are purged", async () => {
    serverId = await owner("trash-disconnect");
    const project = await newProject("lonely");
    await trashProject(userId, project.id);
    await deleteServer(userId, serverId);
    expect((await serverRow(serverId))?.status).toBe("disconnected");
    await restoreTrashedProject(userId, project.id);
    await trashProject(userId, project.id);

    await purgeExpiredTrash(new Date(Date.now() + TRASH_KEEP_MS + 1000));
    expect(await serverRow(serverId)).toBeUndefined();
  });

  it("restores the upload tokens of the app's build workflow", async () => {
    serverId = await owner("trash-tokens");
    const project = await newProject("tokens");
    await ctx.db.insert(schema.buildCredentials).values({
      id: "bc1", projectId: project.id, scope: "upload_production", tokenHash: "h".repeat(64),
      createdAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
    });
    await trashProject(userId, project.id);
    await restoreTrashedProject(userId, project.id);
    expect(await ctx.db.select().from(schema.buildCredentials).where(eq(schema.buildCredentials.projectId, project.id))).toHaveLength(1);
  });

  it("does not let a new app take over the name while the deleted one is still on the server", async () => {
    serverId = await owner("trash-takeover");
    const project = await newProject("shop");
    await ctx.db.insert(schema.deployments).values({
      id: "takeover-dep", projectId: project.id, env: "production", state: "ready", source: "manual",
      branch: "main", port: project.port, releaseId: "r1", createdAt: new Date(),
    });
    await trashProject(userId, project.id);
    await expect(newProject("shop")).rejects.toMatchObject({ status: 409 });

    // Removed from the server too, so the name is free.
    const clean = await newProject("blog");
    await ctx.db.insert(schema.deployments).values({
      id: "clean-dep", projectId: clean.id, env: "production", state: "ready", source: "manual",
      branch: "main", port: clean.port, releaseId: "r2", cleanedUp: true, createdAt: new Date(),
    });
    await trashProject(userId, clean.id);
    await expect(newProject("blog")).resolves.toMatchObject({ slug: "blog" });
  });
});
