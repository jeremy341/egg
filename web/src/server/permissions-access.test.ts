import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";
import { assertProjectAccess, projectAccess, resolveProjectAccess } from "@/server/permissions";

const ALL = { view: true, edit: true, admin: true };
const NONE = { view: false, edit: false, admin: false };

describe("projectAccess", () => {
  it("gives everything to the owner and to organization owners and admins, and nothing to anyone else", () => {
    for (const orgRole of ["owner", "admin", "member", "guest", null] as const) {
      expect(projectAccess({ isOwner: true, orgRole })).toEqual(ALL);
      expect(projectAccess({ isOwner: false, orgRole })).toEqual(orgRole === "owner" || orgRole === "admin" ? ALL : NONE);
    }
  });
});

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
const now = new Date("2026-11-01T00:00:00Z");

beforeAll(async () => {
  ctx = await useFreshDb();
  const users = ["owner", "orgAdmin", "member", "removed", "viewer", "stranger"];
  await ctx.db.insert(schema.users).values(users.map((id) => ({ id, hackClubId: id, name: id, email: `${id}@example.com`, createdAt: now })));
  await ctx.db.insert(schema.servers).values({ id: "s", userId: "owner", nestUsername: "owner", host: "host", publicKey: "key", privateKeyEnc: "sealed", keyFingerprint: "fp", createdAt: now });
  await ctx.db.insert(schema.organizations).values({ id: "org", name: "Org", slug: "org", ownerId: "owner", createdAt: now, updatedAt: now });
  await ctx.db.insert(schema.orgMembers).values([
    { orgId: "org", userId: "owner", role: "owner", createdAt: now },
    { orgId: "org", userId: "orgAdmin", role: "admin", createdAt: now },
    { orgId: "org", userId: "member", role: "member", createdAt: now },
    { orgId: "org", userId: "viewer", role: "guest", createdAt: now },
  ]);
  const base = { serverId: "s", repoUrl: "https://github.com/a/b", runtime: "node" as const, port: 3000, createdAt: now, updatedAt: now };
  await ctx.db.insert(schema.projects).values([
    { ...base, id: "orgProject", userId: "owner", slug: "org-project", name: "Org project", orgId: "org" },
    { ...base, id: "personal", userId: "owner", slug: "personal", name: "Personal", orgId: null },
  ]);
  await ctx.db.insert(schema.projectMembers).values([
    { projectId: "orgProject", userId: "member", role: "member", createdAt: now },
    { projectId: "orgProject", userId: "viewer", role: "viewer", createdAt: now },
    { projectId: "orgProject", userId: "removed", role: "admin", createdAt: now },
    { projectId: "personal", userId: "viewer", role: "viewer", createdAt: now },
  ]);
});
afterAll(async () => ctx.cleanup());

describe("resolveProjectAccess against the database", () => {
  it("org owner and admin see and manage every org project", async () => {
    expect(await resolveProjectAccess("owner", "orgProject")).toEqual(ALL);
    expect(await resolveProjectAccess("orgAdmin", "orgProject")).toEqual(ALL);
  });

  it("an old project role grants nothing, with or without an organization", async () => {
    for (const [user, project] of [["member", "orgProject"], ["viewer", "orgProject"], ["removed", "orgProject"], ["viewer", "personal"]]) {
      expect(await resolveProjectAccess(user, project)).toEqual(NONE);
    }
  });

  it("an unknown project and a stranger get nothing", async () => {
    expect(await resolveProjectAccess("stranger", "orgProject")).toEqual(NONE);
    expect(await resolveProjectAccess("owner", "missing")).toEqual(NONE);
  });

  it("assertProjectAccess answers 404 to anyone without access", async () => {
    await expect(assertProjectAccess("member", "orgProject", "view")).rejects.toMatchObject({ status: 404 });
    await expect(assertProjectAccess("orgAdmin", "orgProject", "admin")).resolves.toEqual(ALL);
  });
});
