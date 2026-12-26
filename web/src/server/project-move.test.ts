import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";
import { confirmProjectMove, listMoveDestinations, listOrgProjects, previewProjectMove } from "@/server/project-move";
import { resolveProjectAccess } from "@/server/permissions";
import { tokenAllowsProject } from "@/server/api-tokens";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
const t0 = new Date("2026-11-01T12:00:00Z");

async function orgOf(projectId: string) {
  return (await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get())?.orgId ?? null;
}

beforeAll(async () => {
  ctx = await useFreshDb();
  const ids = ["owner", "adminA", "memberA", "viewerA", "bothMember", "stranger", "adminB", "memberB", "memberB2", "both"];
  await ctx.db.insert(schema.users).values(ids.map((id) => ({ id, hackClubId: id, name: id, email: `${id}@example.com`, createdAt: t0 })));
  await ctx.db.insert(schema.servers).values({ id: "s", userId: "owner", nestUsername: "owner", host: "host", publicKey: "key", privateKeyEnc: "sealed", keyFingerprint: "fp", createdAt: t0 });
  await ctx.db.insert(schema.organizations).values([
    { id: "orgA", name: "A", slug: "a", ownerId: "owner", createdAt: t0, updatedAt: t0 },
    { id: "orgB", name: "B", slug: "b", ownerId: "owner", createdAt: t0, updatedAt: t0 },
  ]);
  await ctx.db.insert(schema.orgMembers).values([
    { orgId: "orgA", userId: "owner", role: "owner", createdAt: t0 },
    { orgId: "orgA", userId: "adminA", role: "admin", createdAt: t0 },
    { orgId: "orgA", userId: "memberA", role: "member", createdAt: t0 },
    { orgId: "orgA", userId: "viewerA", role: "guest", createdAt: t0 },
    { orgId: "orgA", userId: "bothMember", role: "member", createdAt: t0 },
    { orgId: "orgB", userId: "owner", role: "owner", createdAt: t0 },
    { orgId: "orgB", userId: "adminB", role: "admin", createdAt: t0 },
    { orgId: "orgB", userId: "bothMember", role: "member", createdAt: t0 },
    { orgId: "orgB", userId: "memberB", role: "member", createdAt: t0 },
    { orgId: "orgB", userId: "memberB2", role: "member", createdAt: t0 },
    { orgId: "orgA", userId: "both", role: "admin", createdAt: t0 },
    { orgId: "orgB", userId: "both", role: "admin", createdAt: t0 },
  ]);
  const base = { serverId: "s", repoUrl: "https://github.com/a/b", runtime: "node" as const, port: 3000, createdAt: t0, updatedAt: t0 };
  await ctx.db.insert(schema.projects).values([
    { ...base, id: "p", userId: "owner", slug: "p", name: "P", orgId: "orgA" },
    { ...base, id: "lonely", userId: "owner", slug: "lonely", name: "Lonely", orgId: null },
    { ...base, id: "own", userId: "memberB2", slug: "own", name: "Own", orgId: null },
    { ...base, id: "outsider", userId: "memberA", slug: "outsider", name: "Outsider", orgId: "orgA" },
  ]);
  await ctx.db.insert(schema.projectMembers).values([
    { projectId: "p", userId: "memberA", role: "member", createdAt: t0 },
    { projectId: "p", userId: "viewerA", role: "viewer", createdAt: t0 },
    { projectId: "p", userId: "bothMember", role: "member", createdAt: t0 },
  ]);
});
afterAll(async () => ctx.cleanup());

describe("who may preview or move", () => {
  it("an old project role gives no way to move, or even see, the project", async () => {
    await expect(previewProjectMove("memberA", "p", "orgB")).rejects.toMatchObject({ status: 404 });
    await expect(previewProjectMove("viewerA", "p", "orgB")).rejects.toMatchObject({ status: 404 });
  });

  it("a stranger gets not found", async () => {
    await expect(previewProjectMove("stranger", "p", "orgB")).rejects.toMatchObject({ status: 404 });
  });

  it("the target organization needs admin from the actor", async () => {
    // adminA is an admin of orgA only, so cannot bring the project into orgB.
    // orgB is hidden from adminA, so the answer is the one a missing organization gets.
    await expect(previewProjectMove("adminA", "p", "orgB")).rejects.toMatchObject({ status: 404, message: "Organization not found" });
    // memberB2 belongs to orgB without running it, and an ordinary member may know that much.
    await expect(previewProjectMove("memberB2", "own", "orgB")).rejects.toMatchObject({ status: 403 });
  });

  it("an unknown target organization is not found", async () => {
    await expect(previewProjectMove("owner", "p", "nope")).rejects.toMatchObject({ status: 404 });
  });

  it("moving to where the project already is is refused", async () => {
    await expect(previewProjectMove("owner", "p", "orgA")).rejects.toMatchObject({ status: 400 });
  });
});

describe("preview", () => {
  it("lists every person whose access would shrink, and no one whose access stays", async () => {
    const preview = await previewProjectMove("owner", "p", "orgB");
    const byUser = Object.fromEntries(preview.losing.map((c) => [c.userId, c]));
    // Org admin of orgA is not in orgB: admin access goes entirely.
    expect(byUser.adminA).toEqual({ userId: "adminA", name: "adminA", before: "admin", after: "none" });
    // Old project roles grant nothing, so their holders have nothing to lose.
    expect(byUser.memberA).toBeUndefined();
    expect(byUser.viewerA).toBeUndefined();
    // The owner keeps everything, so is never listed.
    expect(byUser.owner).toBeUndefined();
  });

  it("is read-only: the project stays where it was", async () => {
    await previewProjectMove("owner", "p", "orgB");
    expect(await orgOf("p")).toBe("orgA");
  });

  it("moving a personal project into an org loses nobody's access", async () => {
    const preview = await previewProjectMove("owner", "lonely", "orgB");
    expect(preview.losing).toEqual([]);
  });

  it("moving out of an org to personal: an org admin can do it, and only the org admins lose access", async () => {
    const preview = await previewProjectMove("adminA", "p", null);
    expect(preview.losing.map((c) => c.userId)).toEqual(["adminA", "both"]);
    expect(preview.losing[0]).toMatchObject({ before: "admin", after: "none" });
  });
});

describe("confirm", () => {
  it("refuses a stale digest and changes nothing", async () => {
    const preview = await previewProjectMove("owner", "lonely", "orgB");
    // Something changes after the preview: an admin joins the destination.
    await ctx.db.insert(schema.orgMembers).values({ orgId: "orgB", userId: "stranger", role: "admin", createdAt: t0 });
    await expect(confirmProjectMove("owner", "lonely", "orgB", preview.digest)).rejects.toMatchObject({ status: 409 });
    expect(await orgOf("lonely")).toBeNull();
    await ctx.db.delete(schema.orgMembers).where(eq(schema.orgMembers.userId, "stranger"));
  });

  it("applies the move when the digest matches the current preview", async () => {
    const preview = await previewProjectMove("owner", "lonely", "orgB");
    await expect(confirmProjectMove("owner", "lonely", "orgB", preview.digest)).resolves.toEqual({ fromOrgId: null, toOrgId: "orgB", actorAccess: "admin" });
    expect(await orgOf("lonely")).toBe("orgB");
  });

  it("a digest from one move cannot confirm a different move", async () => {
    const preview = await previewProjectMove("owner", "p", "orgB");
    await expect(confirmProjectMove("owner", "p", null, preview.digest)).rejects.toMatchObject({ status: 409 });
    expect(await orgOf("p")).toBe("orgA");
  });

  it("after a confirmed move, the people who lost access are denied at the server", async () => {
    const preview = await previewProjectMove("owner", "p", "orgB");
    await confirmProjectMove("owner", "p", "orgB", preview.digest);
    expect(await orgOf("p")).toBe("orgB");
    await expect(previewProjectMove("memberA", "p", "orgA")).rejects.toMatchObject({ status: 404 });
  });
});

describe("secrets stay with the people who should have them", () => {
  let seq = 0;
  /** A project of `owner`'s with its own members, so these tests do not disturb the shared ones. */
  async function project(orgId: string | null, members: [string, "admin" | "member" | "viewer"][] = [], userId = "owner") {
    const id = `x${++seq}`;
    await ctx.db.insert(schema.projects).values({
      id, userId, serverId: "s", slug: id, name: id, orgId, repoUrl: "https://github.com/a/b", runtime: "node", port: 3000, createdAt: t0, updatedAt: t0,
    });
    for (const [member, role] of members) await ctx.db.insert(schema.projectMembers).values({ projectId: id, userId: member, role, createdAt: t0 });
    return id;
  }
  const move = async (actor: string, id: string, to: string | null) =>
    confirmProjectMove(actor, id, to, (await previewProjectMove(actor, id, to)).digest);
  const rolesOn = async (id: string) =>
    (await ctx.db.select().from(schema.projectMembers).where(eq(schema.projectMembers.projectId, id))).map((r) => r.userId).sort();

  it("a stranger cannot tell where a project is, even by guessing its organization", async () => {
    await expect(previewProjectMove("stranger", "p", "orgB")).rejects.toMatchObject({ status: 404, message: "Project not found" });
    await expect(previewProjectMove("stranger", "p", "orgA")).rejects.toMatchObject({ status: 404, message: "Project not found" });
    await expect(listMoveDestinations("stranger", "p")).rejects.toMatchObject({ status: 404 });
  });

  it("an old project admin role cannot take a project anywhere", async () => {
    const id = await project(null, [["adminB", "admin"]]);
    await expect(previewProjectMove("adminB", id, "orgB")).rejects.toMatchObject({ status: 404 });
    await expect(listMoveDestinations("adminB", id)).rejects.toMatchObject({ status: 404 });
    expect(await orgOf(id)).toBeNull();
  });

  it("an admin of both organizations cannot move someone's project into one its owner is not in", async () => {
    // "outsider" belongs to memberA, who is not in orgB: orgB's admins would get memberA's secrets.
    await expect(previewProjectMove("both", "outsider", "orgB")).rejects.toMatchObject({ status: 409 });
    expect((await listMoveDestinations("both", "outsider")).destinations.map((d) => d.orgId)).toEqual([null]);
    expect(await orgOf("outsider")).toBe("orgA");
  });

  it("lists who gains access, and gives it to nobody else", async () => {
    const id = await project(null);
    const preview = await previewProjectMove("owner", id, "orgB");
    expect(preview.gaining.map((c) => [c.userId, c.before, c.after])).toEqual([
      ["adminB", "none", "admin"],
      ["both", "none", "admin"],
    ]);
    await confirmProjectMove("owner", id, "orgB", preview.digest);
    expect(await resolveProjectAccess("adminB", id)).toMatchObject({ admin: true });
    expect(await resolveProjectAccess("memberB", id)).toMatchObject({ view: false });
  });

  it("refuses a confirm when an admin joined the destination after the review", async () => {
    const id = await project(null);
    const preview = await previewProjectMove("owner", id, "orgB");
    await ctx.db.insert(schema.orgMembers).values({ orgId: "orgB", userId: "stranger", role: "admin", createdAt: t0 });
    await expect(confirmProjectMove("owner", id, "orgB", preview.digest)).rejects.toMatchObject({ status: 409 });
    await ctx.db.delete(schema.orgMembers).where(eq(schema.orgMembers.userId, "stranger"));
    expect(await orgOf(id)).toBeNull();
  });

  it("checks rights again on confirm: an actor who lost the admin role is refused", async () => {
    const id = await project("orgA");
    const preview = await previewProjectMove("both", id, "orgB");
    const inB = and(eq(schema.orgMembers.orgId, "orgB"), eq(schema.orgMembers.userId, "both"));
    await ctx.db.update(schema.orgMembers).set({ role: "member" }).where(inB);
    await expect(confirmProjectMove("both", id, "orgB", preview.digest)).rejects.toMatchObject({ status: 403 });
    await ctx.db.update(schema.orgMembers).set({ role: "admin" }).where(inB);
    expect(await orgOf(id)).toBe("orgA");
  });

  it("keeps old project role rows, which grant nothing wherever the project goes", async () => {
    const id = await project("orgA", [["memberA", "member"], ["bothMember", "viewer"]]);
    await move("owner", id, "orgB");
    await move("owner", id, null);
    expect(await rolesOn(id)).toEqual(["bothMember", "memberA"]);
    expect(await resolveProjectAccess("memberA", id)).toMatchObject({ view: false });
    expect(await resolveProjectAccess("bothMember", id)).toMatchObject({ view: false });
  });

  it("refuses a suspended actor whose grace period is over, and leaves the project alone", async () => {
    const id = await project(null);
    const preview = await previewProjectMove("owner", id, "orgB");
    await ctx.db.update(schema.users).set({ status: "suspended", suspendedAt: t0, graceEndsAt: t0 }).where(eq(schema.users.id, "owner"));
    await expect(confirmProjectMove("owner", id, "orgB", preview.digest)).rejects.toMatchObject({ status: 403, code: "account_suspended" });
    await ctx.db.update(schema.users).set({ status: "active", suspendedAt: null, graceEndsAt: null }).where(eq(schema.users.id, "owner"));
    expect(await orgOf(id)).toBeNull();
  });

  it("keeps the project's own resource limits, so a move is no way around them", async () => {
    const id = await project("orgA");
    await ctx.db.insert(schema.projectResourceLimits).values({ projectId: id, cpuCores: 1, memoryLimitMb: 256, updatedAt: t0 });
    await move("owner", id, "orgB");
    expect(await ctx.db.select().from(schema.projectResourceLimits).where(eq(schema.projectResourceLimits.projectId, id)).get()).toMatchObject({ cpuCores: 1, memoryLimitMb: 256 });
  });

  it("writes the move to the log of both organizations, and a refused one to neither", async () => {
    const id = await project("orgA");
    await expect(confirmProjectMove("owner", id, "orgB", "0".repeat(64))).rejects.toMatchObject({ status: 409 });
    const rows = () => ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.target, id));
    expect(await rows()).toEqual([]);
    await move("owner", id, "orgB");
    expect((await rows()).map((r) => [r.action, r.orgId, r.level, r.userId]).sort()).toEqual([
      ["project.move", "orgA", "organization", "owner"],
      ["project.receive", "orgB", "organization", "owner"],
    ]);
  });

  it("tells an actor who gave the project away that they can no longer open it", async () => {
    const own = await project("orgA");
    expect((await move("owner", own, "orgB")).actorAccess).toBe("admin");
    const theirs = await project("orgA");
    // adminA runs orgA only: a personal project is the owner's alone.
    const result = await move("adminA", theirs, null);
    expect(result).toMatchObject({ fromOrgId: "orgA", toOrgId: null, actorAccess: "none" });
    expect(await resolveProjectAccess("adminA", theirs)).toMatchObject({ view: false });
  });

  it("names who gained and who lost access in the log, not only how many", async () => {
    const id = await project("orgA", [["memberA", "member"]]);
    await move("owner", id, "orgB");
    const entry = (await ctx.db.select().from(schema.auditLog).where(and(eq(schema.auditLog.target, id), eq(schema.auditLog.action, "project.move"))))[0];
    const meta = JSON.parse(entry.meta!);
    expect(meta).toMatchObject({ from: "orgA", to: "orgB" });
    // "both" runs both organizations, so nothing changes for them.
    expect(meta.gained).toEqual(["adminB"]);
    expect([...meta.lost].sort()).toEqual(["adminA"]);
    // Names and e-mail addresses are not copied into the log.
    expect(JSON.stringify(meta)).not.toContain("@");
  });

  it("refuses a confirm after the project changed hands, even if the access picture looks alike", async () => {
    const id = await project("orgA");
    const preview = await previewProjectMove("both", id, "orgB");
    await ctx.db.update(schema.projects).set({ userId: "bothMember" }).where(eq(schema.projects.id, id));
    await expect(confirmProjectMove("both", id, "orgB", preview.digest)).rejects.toMatchObject({ status: 409 });
    expect(await orgOf(id)).toBe("orgA");
  });

  it("refuses a confirm when the owner left the destination after the review", async () => {
    const id = await project("orgA", [], "bothMember");
    const preview = await previewProjectMove("both", id, "orgB");
    const inB = and(eq(schema.orgMembers.orgId, "orgB"), eq(schema.orgMembers.userId, "bothMember"));
    await ctx.db.delete(schema.orgMembers).where(inB);
    await expect(confirmProjectMove("both", id, "orgB", preview.digest)).rejects.toMatchObject({ status: 409 });
    await ctx.db.insert(schema.orgMembers).values({ orgId: "orgB", userId: "bothMember", role: "member", createdAt: t0 });
    expect(await orgOf(id)).toBe("orgA");
  });

  it("refuses an actor who is only a member of the destination, even for their own project", async () => {
    const id = await project(null, [], "memberB");
    await expect(previewProjectMove("memberB", id, "orgB")).rejects.toMatchObject({ status: 403 });
    expect((await listMoveDestinations("memberB", id)).destinations).toEqual([]);
  });

  it("changes nothing when any step of a refused move fails", async () => {
    const id = await project("orgA", [["memberA", "member"]]);
    const preview = await previewProjectMove("owner", id, "orgB");
    await ctx.db.update(schema.users).set({ status: "suspended", suspendedAt: t0, graceEndsAt: t0 }).where(eq(schema.users.id, "owner"));
    await expect(confirmProjectMove("owner", id, "orgB", preview.digest)).rejects.toMatchObject({ status: 403 });
    await ctx.db.update(schema.users).set({ status: "active", suspendedAt: null, graceEndsAt: null }).where(eq(schema.users.id, "owner"));
    expect(await orgOf(id)).toBe("orgA");
    expect(await rolesOn(id)).toEqual(["memberA"]);
    expect(await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.target, id))).toEqual([]);
  });

  it("offers only places the actor runs, and lists an organization's projects to its admins alone", async () => {
    const id = await project("orgA");
    expect((await listMoveDestinations("owner", id)).destinations.map((d) => d.orgId)).toEqual([null, "orgB"]);
    expect((await listMoveDestinations("adminA", id)).destinations.map((d) => d.orgId)).toEqual([null]);
    expect((await listOrgProjects("adminA", "orgA")).map((p) => p.id)).toContain(id);
    await expect(listOrgProjects("memberA", "orgA")).rejects.toMatchObject({ status: 403 });
    await expect(listOrgProjects("stranger", "orgA")).rejects.toMatchObject({ status: 404 });
  });
});

describe("a move leaves API tokens and notification routes as they are, and checks access on every use", () => {
  it("keeps a token's project selection, and a token reaches the project only where its owner still has access", async () => {
    const id = `tok-${Date.now()}`;
    await ctx.db.insert(schema.projects).values({
      id, userId: "owner", serverId: "s", slug: id, name: id, orgId: "orgA", repoUrl: "https://github.com/a/b", runtime: "node", port: 3000, createdAt: t0, updatedAt: t0,
    });
    await ctx.db.insert(schema.apiTokens).values({
      id: `${id}-t`, userId: "adminA", name: "scoped", prefix: "egg_x", hash: `${id}-h`, scopes: JSON.stringify(["projects:read"]),
      projectIds: JSON.stringify([id]), createdAt: t0, expiresAt: new Date("2027-01-01T00:00:00Z"),
    });
    const principal = { userId: "adminA", tokenId: `${id}-t`, scopes: ["projects:read" as const], projectIds: [id] };
    expect(tokenAllowsProject(principal, id)).toBe(true);
    expect((await resolveProjectAccess("adminA", id)).view).toBe(true);

    await confirmProjectMove("owner", id, "orgB", (await previewProjectMove("owner", id, "orgB")).digest);

    const row = await ctx.db.select().from(schema.apiTokens).where(eq(schema.apiTokens.id, `${id}-t`)).get();
    expect(JSON.parse(row!.projectIds)).toEqual([id]);
    // The selection still names the project, but adminA is not in orgB: the token reaches nothing there.
    expect(tokenAllowsProject(principal, id)).toBe(true);
    expect((await resolveProjectAccess("adminA", id)).view).toBe(false);
  });

  it("notification routes stay on the project and keep pointing at the owner's destination", async () => {
    const id = `notif-${Date.now()}`;
    await ctx.db.insert(schema.projects).values({
      id, userId: "owner", serverId: "s", slug: id, name: id, orgId: null, repoUrl: "https://github.com/a/b", runtime: "node", port: 3000, createdAt: t0, updatedAt: t0,
    });
    await ctx.db.insert(schema.notificationDestinations).values({
      id: `${id}-d`, userId: "owner", name: "Team", kind: "slack", targetEnc: "sealed", host: "hooks.example", enabled: true, createdAt: t0, updatedAt: t0,
    });
    await ctx.db.insert(schema.projectNotificationRoutes).values({
      id: `${id}-r`, projectId: id, destinationId: `${id}-d`, events: JSON.stringify(["deployments"]), createdAt: t0, updatedAt: t0,
    });

    await confirmProjectMove("owner", id, "orgB", (await previewProjectMove("owner", id, "orgB")).digest);

    const route = await ctx.db.select().from(schema.projectNotificationRoutes).where(eq(schema.projectNotificationRoutes.id, `${id}-r`)).get();
    expect(route).toMatchObject({ projectId: id, destinationId: `${id}-d` });
    // Destinations belong to an account, not an organization, so no member of orgB gains or loses the webhook.
    const destination = await ctx.db.select().from(schema.notificationDestinations).where(eq(schema.notificationDestinations.id, `${id}-d`)).get();
    expect(destination?.userId).toBe("owner");
  });
});
