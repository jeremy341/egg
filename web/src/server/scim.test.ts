import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { GET as listUsersRoute } from "@/app/api/scim/v2/Users/route";
import { getDb, schema } from "@/server/db";
import { upsertUser } from "@/server/auth/session";
import {
  deleteScimUser,
  getScimUser,
  issueScimToken,
  listScimUsers,
  provisionScimUser,
  revokeScimToken,
  scimPatchChanges,
  scimPrincipalFor,
  type ScimPrincipal,
  updateScimUser,
} from "@/server/scim";
import { acceptInvitation, createInvitation } from "@/server/invitations";
import { changeMemberRole, createOrganization } from "@/server/organizations";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let owner: { id: string };
let admin: { id: string };
let member: { id: string };
let outsider: { id: string };
let newcomer: { id: string };
let orgA: string;
let orgB: string;

/** Invite by email and accept as that account. The link carries the token; no mail is configured in tests. */
async function inviteAndAccept(actorId: string, orgId: string, user: { id: string }, email: string, role: "member" | "admin" = "member") {
  const invited = await createInvitation(actorId, orgId, { email, role });
  if (invited.delivery !== "link") throw new Error("Tests expect the invitation link to be returned");
  await acceptInvitation(user.id, invited.link.split("/").pop() ?? "");
}

async function principal(secret: string): Promise<ScimPrincipal> {
  return scimPrincipalFor(secret);
}

async function userCount(): Promise<number> {
  return (await (await getDb()).select({ id: schema.users.id }).from(schema.users)).length;
}

beforeAll(async () => {
  ctx = await useFreshDb();
  owner = await upsertUser({ id: "scim-owner", name: "Owner", email: "owner@example.com", slackId: null, emailVerified: true });
  admin = await upsertUser({ id: "scim-admin", name: "Admin", email: "admin@example.com", slackId: null, emailVerified: true });
  member = await upsertUser({ id: "scim-member", name: "Member", email: "member@example.com", slackId: null, emailVerified: true });
  outsider = await upsertUser({ id: "scim-outsider", name: "Outsider", email: "outsider@example.com", slackId: null, emailVerified: true });
  // An existing account whose email a SCIM client will provision. It must not be taken over.
  newcomer = await upsertUser({ id: "scim-newcomer", name: "Newcomer", email: "newcomer@example.com", slackId: null, emailVerified: true });

  orgA = (await createOrganization(owner.id, "SCIM Org A")).id;
  orgB = (await createOrganization(outsider.id, "SCIM Org B")).id;
  await (await getDb()).insert(schema.orgMembers).values({ orgId: orgA, userId: admin.id, role: "admin", createdAt: new Date() });
  await inviteAndAccept(owner.id, orgA, member, "member@example.com");
});

afterAll(async () => {
  await ctx.cleanup();
});

describe("SCIM tokens", () => {
  it("lets only owners and admins create or rotate the token, stores only a hash, and revokes the old token on rotation", async () => {
    await expect(issueScimToken(member.id, orgA)).rejects.toMatchObject({ status: 403 });

    const first = await issueScimToken(admin.id, orgA);
    expect(first.secret.startsWith("egg_scim_")).toBe(true);
    expect(first.rotated).toBe(false);

    const stored = JSON.stringify(await (await getDb()).select().from(schema.orgScimTokens));
    expect(stored).not.toContain(first.secret);

    const second = await issueScimToken(owner.id, orgA);
    expect(second.rotated).toBe(true);
    await expect(scimPrincipalFor(first.secret)).rejects.toMatchObject({ status: 401 });
    await expect(scimPrincipalFor(second.secret)).resolves.toMatchObject({ orgId: orgA });
  });
});

describe("SCIM token scope", () => {
  it("answers 404 for another organization's user and never lists it", async () => {
    const tokenA = await principal((await issueScimToken(owner.id, orgA)).secret);
    const tokenB = await principal((await issueScimToken(outsider.id, orgB)).secret);
    const victim = await provisionScimUser(tokenB, "victim@example.com");

    await expect(getScimUser(tokenA, victim.user.id)).rejects.toMatchObject({ status: 404 });
    await expect(updateScimUser(tokenA, victim.user.id, { active: false })).rejects.toMatchObject({ status: 404 });
    await expect(deleteScimUser(tokenA, victim.user.id)).rejects.toMatchObject({ status: 404 });
    const listed = await listScimUsers(tokenA, { email: "victim@example.com", startIndex: 1, count: 100 });
    expect(listed.total).toBe(0);

    // The other organization's invitation is still pending.
    const [row] = await (await getDb()).select().from(schema.invitations).where(eq(schema.invitations.id, victim.user.id));
    expect(row.cancelledAt).toBeNull();
  });
});

describe("SCIM provisioning", () => {
  it("invites an existing account as a pending member without attaching it, and creates no account", async () => {
    const tokenA = await principal((await issueScimToken(owner.id, orgA)).secret);
    const usersBefore = await userCount();

    const created = await provisionScimUser(tokenA, "  Newcomer@Example.com ");
    expect(created.user.email).toBe("newcomer@example.com");
    expect(created.user.active).toBe(false);

    const memberships = await (await getDb()).select().from(schema.orgMembers).where(eq(schema.orgMembers.userId, newcomer.id));
    expect(memberships).toHaveLength(0);
    expect(await userCount()).toBe(usersBefore);

    // A second provision while the invitation is pending is a uniqueness conflict.
    await expect(provisionScimUser(tokenA, "newcomer@example.com")).rejects.toMatchObject({ status: 409 });
  });
});

describe("SCIM role limits", () => {
  it("never grants owner or admin, and never changes an owner or admin", async () => {
    const tokenA = await principal((await issueScimToken(owner.id, orgA)).secret);

    // Owners are not addressable over SCIM at all: their ids are not invitations.
    await expect(deleteScimUser(tokenA, owner.id)).rejects.toMatchObject({ status: 404 });

    // Someone invited and then promoted to admin by an owner.
    const promoted = await upsertUser({ id: "scim-promoted", name: "Promoted", email: "promoted@example.com", slackId: null, emailVerified: true });
    await inviteAndAccept(owner.id, orgA, promoted, "promoted@example.com");
    await changeMemberRole(owner.id, orgA, promoted.id, "admin");
    const listed = await listScimUsers(tokenA, { email: "promoted@example.com", startIndex: 1, count: 10 });
    const promotedRow = listed.users[0];
    expect(promotedRow.active).toBe(true);

    await expect(updateScimUser(tokenA, promotedRow.id, { active: false })).rejects.toMatchObject({ status: 403 });
    const stillMember = await (await getDb()).select().from(schema.orgMembers).where(eq(schema.orgMembers.userId, promoted.id));
    expect(stillMember).toHaveLength(1);
    expect(stillMember[0].role).toBe("admin");
  });
});

describe("SCIM deprovisioning", () => {
  it("removes the membership but keeps the account, and refuses to change userName", async () => {
    const tokenA = await principal((await issueScimToken(owner.id, orgA)).secret);
    const [listed] = (await listScimUsers(tokenA, { email: "member@example.com", startIndex: 1, count: 10 })).users;
    expect(listed.active).toBe(true);

    await expect(updateScimUser(tokenA, listed.id, { userName: "someone-else@example.com" })).rejects.toMatchObject({ status: 400 });

    const after = await deleteScimUser(tokenA, listed.id).then(() => getScimUser(tokenA, listed.id));
    expect(after.active).toBe(false);
    const memberships = await (await getDb()).select().from(schema.orgMembers).where(eq(schema.orgMembers.userId, member.id));
    expect(memberships).toHaveLength(0);
    const accounts = await (await getDb()).select().from(schema.users).where(eq(schema.users.id, member.id));
    expect(accounts).toHaveLength(1);

    // Reactivating issues a new invitation, so the person has to accept again.
    const reactivated = await updateScimUser(tokenA, listed.id, { active: true });
    expect(reactivated.user.id).not.toBe(listed.id);
    expect(reactivated.user.active).toBe(false);
  });
});

describe("SCIM token lifetime", () => {
  it("stops working when its creator loses admin rank, and when it is revoked", async () => {
    const orgC = (await createOrganization(owner.id, "SCIM Org C")).id;
    const tempAdmin = await upsertUser({ id: "scim-temp-admin", name: "Temp", email: "temp@example.com", slackId: null, emailVerified: true });
    await inviteAndAccept(owner.id, orgC, tempAdmin, "temp@example.com");
    await changeMemberRole(owner.id, orgC, tempAdmin.id, "admin");
    const { secret } = await issueScimToken(tempAdmin.id, orgC);
    await expect(scimPrincipalFor(secret)).resolves.toMatchObject({ orgId: orgC });

    await changeMemberRole(owner.id, orgC, tempAdmin.id, "member");
    await expect(scimPrincipalFor(secret)).rejects.toMatchObject({ status: 401 });

    const fresh = await issueScimToken(owner.id, orgC);
    await revokeScimToken(owner.id, orgC);
    await expect(scimPrincipalFor(fresh.secret)).rejects.toMatchObject({ status: 401 });
  });
});

describe("SCIM HTTP surface", () => {
  it("answers in SCIM error form for missing tokens and for unsupported filters", async () => {
    const anonymous = await listUsersRoute(new Request("http://localhost/api/scim/v2/Users"));
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("content-type")).toContain("application/scim+json");
    expect(await anonymous.json()).toMatchObject({ schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], status: "401" });

    const { secret } = await issueScimToken(owner.id, orgA);
    const unsupported = await listUsersRoute(
      new Request('http://localhost/api/scim/v2/Users?filter=displayName%20eq%20%22x%22', { headers: { authorization: `Bearer ${secret}` } })
    );
    expect(unsupported.status).toBe(400);
    expect(await unsupported.json()).toMatchObject({ scimType: "invalidFilter" });
  });

  it("parses patch operations for active and rejects operations it cannot apply", () => {
    expect(scimPatchChanges({ Operations: [{ op: "Replace", path: "active", value: "False" }] })).toEqual({ active: false });
    expect(scimPatchChanges({ Operations: [{ op: "replace", value: { active: true, name: "ignored" } }] })).toEqual({ active: true });
    expect(() => scimPatchChanges({ Operations: [{ op: "remove", path: "active" }] })).toThrow();
    expect(() => scimPatchChanges({ Operations: [] })).toThrow();
  });
});
