import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { HttpError } from "@/server/http";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import {
  createStatusCollection,
  deleteStatusCollection,
  getPublicCollection,
  getStatusCollection,
  listStatusCollections,
  publishStatusCollection,
  setMembers,
  unpublishStatusCollection,
  updateStatusCollection,
} from "@/server/status-collections";
import { useFreshDb } from "@/server/test/db";
import { GET as publicCollectionRoute } from "@/app/api/status/collections/[key]/route";

vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: async () => undefined,
}));

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let owner: { id: string };
let other: { id: string };
let firstProjectId: string;
let secondProjectId: string;
let otherProjectId: string;

beforeAll(async () => {
  ctx = await useFreshDb();
  owner = await upsertUser({ id: "collection-owner", name: "Owner", email: null, slackId: null });
  other = await upsertUser({ id: "collection-other", name: "Other", email: null, slackId: null });
  const ownerServerId = (await createServer(owner.id, "collection-owner-server")).id;
  const otherServerId = (await createServer(other.id, "collection-other-server")).id;
  const base = { repoUrl: "https://github.com/acme/app.git", runtime: "node" as const, port: 3000 };
  firstProjectId = (await createProject(owner.id, { ...base, serverId: ownerServerId, name: "First app", slug: "first-app" })).id;
  secondProjectId = (await createProject(owner.id, { ...base, serverId: ownerServerId, name: "Second app", slug: "second-app", port: 3100 })).id;
  otherProjectId = (await createProject(other.id, { ...base, serverId: otherServerId, name: "Other app", slug: "other-app" })).id;
});

afterAll(async () => {
  await ctx.cleanup();
});

const publicRequest = (key: string, headers: Record<string, string> = {}) =>
  new NextRequest(`http://localhost:3000/api/status/collections/${key}`, { headers });

const routeContext = (key: string) => ({ params: Promise.resolve({ key }) });

describe("status page collections", () => {
  it("creates, lists, updates, and deletes an owner's collection", async () => {
    const created = await createStatusCollection(owner.id, { name: "  Product  ", projectIds: [firstProjectId] });
    expect(created.name).toBe("Product");
    expect(created.projectIds).toEqual([firstProjectId]);
    expect(created.published).toBe(false);
    expect(created.url).toBeNull();
    expect((await listStatusCollections(owner.id)).map((item) => item.id)).toContain(created.id);
    expect(await listStatusCollections(other.id)).toEqual([]);

    const updated = await updateStatusCollection(owner.id, created.id, { name: "Product group", projectIds: [secondProjectId, firstProjectId] });
    expect(updated.name).toBe("Product group");
    expect(updated.projectIds).toEqual([secondProjectId, firstProjectId]);

    await deleteStatusCollection(owner.id, created.id);
    await expect(getStatusCollection(owner.id, created.id)).rejects.toMatchObject({ status: 404 });
    await expect(deleteStatusCollection(owner.id, created.id)).rejects.toMatchObject({ status: 404 });
  });

  it("rejects projects owned by someone else without changing membership", async () => {
    const collection = await createStatusCollection(owner.id, { name: "Owned", projectIds: [firstProjectId] });

    await expect(setMembers(owner.id, collection.id, [otherProjectId])).rejects.toMatchObject({ status: 404 });
    await expect(createStatusCollection(owner.id, { name: "Invalid", projectIds: [otherProjectId] })).rejects.toMatchObject({ status: 404 });
    expect((await getStatusCollection(owner.id, collection.id)).projectIds).toEqual([firstProjectId]);
  });

  it("stores member positions from the supplied order", async () => {
    const collection = await createStatusCollection(owner.id, { name: "Ordered", projectIds: [firstProjectId] });
    await setMembers(owner.id, collection.id, [secondProjectId, firstProjectId]);

    const rows = await ctx.db
      .select({ projectId: schema.statusPageCollectionMembers.projectId, position: schema.statusPageCollectionMembers.position })
      .from(schema.statusPageCollectionMembers)
      .where(eq(schema.statusPageCollectionMembers.collectionId, collection.id))
      .orderBy(schema.statusPageCollectionMembers.position);
    expect(rows).toEqual([
      { projectId: secondProjectId, position: 0 },
      { projectId: firstProjectId, position: 1 },
    ]);
  });

  it("publishes and unpublishes with unguessable keys; unknown keys return null", async () => {
    const collection = await createStatusCollection(owner.id, { name: "Published", projectIds: [] });
    const published = await publishStatusCollection(owner.id, collection.id);
    expect(published.published).toBe(true);
    expect(published.url).toMatch(/^http:\/\/localhost:3000\/status\/collections\/[A-Za-z0-9_-]{12}$/);

    const key = published.url!.split("/").at(-1)!;
    expect(await getPublicCollection(key)).toMatchObject({ name: "Published", members: [] });
    expect(await getPublicCollection("unknown-key")).toBeNull();

    const unpublished = await unpublishStatusCollection(owner.id, collection.id);
    expect(unpublished).toMatchObject({ published: false, url: null });
    expect(await getPublicCollection(key)).toBeNull();
  });

  it("returns only public fields from the public JSON route", async () => {
    const collection = await createStatusCollection(owner.id, { name: "Customer apps", projectIds: [secondProjectId, firstProjectId] });
    const now = new Date();
    await ctx.db.update(schema.projects).set({ monitorState: "down", monitorSince: new Date("2026-12-03T11:00:00.000Z") }).where(eq(schema.projects.id, firstProjectId));
    await ctx.db.insert(schema.deployments).values({
      id: "public-collection-deploy",
      projectId: firstProjectId,
      env: "production",
      state: "ready",
      source: "manual",
      branch: "main",
      port: 3000,
      releaseId: "public-release",
      createdAt: new Date(now.getTime() - 60 * 60 * 1000),
    });
    // The age is that of the newest successful production release: not an older one, a preview or a failure.
    const release = { projectId: firstProjectId, source: "manual" as const, branch: "main", port: 3000 };
    await ctx.db.insert(schema.deployments).values([
      { ...release, id: "older-ready", env: "production", state: "ready", releaseId: "older", createdAt: new Date(now.getTime() - 5 * 86_400_000) },
      { ...release, id: "newer-failed", env: "production", state: "error", releaseId: "failed", createdAt: new Date(now.getTime() - 60_000) },
      { ...release, id: "newer-preview", env: "preview", state: "ready", releaseId: "preview", createdAt: new Date(now.getTime() - 60_000) },
    ]);
    const published = await publishStatusCollection(owner.id, collection.id);
    const key = published.url!.split("/").at(-1)!;

    const response = await publicCollectionRoute(publicRequest(key), routeContext(key));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=60");
    expect(response.headers.get("etag")).toMatch(/^"[A-Za-z0-9_-]+"$/);
    const body = await response.json();
    expect(Object.keys(body).sort()).toEqual(["members", "name", "updatedAt"]);
    expect(body.name).toBe("Customer apps");
    expect(body.members.map((member: { slug: string }) => member.slug)).toEqual(["second-app", "first-app"]);
    expect(body.members[1]).toEqual({
      slug: "first-app",
      name: "First app",
      monitorState: "down",
      monitorSince: "2026-12-03T11:00:00.000Z",
      lastDeployAge: "1h ago",
    });
    expect(JSON.stringify(body)).not.toContain(owner.id);
    expect(JSON.stringify(body)).not.toContain(firstProjectId);
    expect(body.members.every((member: Record<string, unknown>) =>
      Object.keys(member).sort().join(",") === "lastDeployAge,monitorSince,monitorState,name,slug"
    )).toBe(true);

    const cached = await publicCollectionRoute(publicRequest(key, { "if-none-match": response.headers.get("etag")! }), routeContext(key));
    expect(cached.status).toBe(304);
    expect(await cached.text()).toBe("");
  });

  it("returns a JSON 404 for an unpublished or unknown public key", async () => {
    const response = await publicCollectionRoute(publicRequest("not-a-real-key"), routeContext("not-a-real-key"));
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
  });

  it("returns 404 when another owner tries to update or delete a collection", async () => {
    const collection = await createStatusCollection(owner.id, { name: "Private" });
    await expect(updateStatusCollection(other.id, collection.id, { name: "Changed" })).rejects.toBeInstanceOf(HttpError);
    await expect(deleteStatusCollection(other.id, collection.id)).rejects.toMatchObject({ status: 404 });
    expect((await getStatusCollection(owner.id, collection.id)).name).toBe("Private");
  });

  it("drops an app from the page once it belongs to someone else", async () => {
    const created = await createStatusCollection(owner.id, { name: "Transfers", projectIds: [firstProjectId, secondProjectId] });
    const published = await publishStatusCollection(owner.id, created.id);
    const key = published.url!.split("/").at(-1)!;
    const move = (userId: string) => ctx.db.update(schema.projects).set({ userId }).where(eq(schema.projects.id, secondProjectId));
    await move(other.id);
    try {
      expect((await getPublicCollection(key))?.members.map((m) => m.slug)).toEqual(["first-app"]);
      expect((await getStatusCollection(owner.id, created.id)).projectIds).toEqual([firstProjectId]);
    } finally {
      await move(owner.id);
    }
  });
});
