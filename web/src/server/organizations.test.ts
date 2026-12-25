import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { schema } from "@/server/db";
import { changeMemberRole, createOrganization, removeOrgMember } from "@/server/organizations";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
beforeAll(async () => { ctx = await useFreshDb(); });
afterAll(async () => { await ctx.cleanup(); });

async function organizationWithTwoOwners(id: string) {
  const first = `${id}-first`;
  const second = `${id}-second`;
  const createdAt = new Date();
  await ctx.db.insert(schema.users).values([
    { id: first, hackClubId: first, name: "First owner", createdAt },
    { id: second, hackClubId: second, name: "Second owner", createdAt },
  ]);
  const { id: orgId } = await createOrganization(first, id);
  await ctx.db.insert(schema.orgMembers).values({ orgId, userId: second, role: "owner", createdAt });
  return { orgId, first, second };
}

it("reassigns the organization's owner reference when that owner is demoted", async () => {
  const { orgId, first, second } = await organizationWithTwoOwners("demotion");

  await changeMemberRole(second, orgId, first, "member");

  const org = await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId)).get();
  expect(org?.ownerId).toBe(second);
});

it("reassigns the organization's owner reference when that owner is removed", async () => {
  const { orgId, first, second } = await organizationWithTwoOwners("removal");

  await removeOrgMember(second, orgId, first);

  const org = await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId)).get();
  expect(org?.ownerId).toBe(second);
});

it("keeps an owner when two owners demote themselves concurrently", async () => {
  const { orgId, first, second } = await organizationWithTwoOwners("concurrent");

  const outcomes = await Promise.allSettled([
    changeMemberRole(first, orgId, first, "member"),
    changeMemberRole(second, orgId, second, "member"),
  ]);

  expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
  const members = await ctx.db.select().from(schema.orgMembers).where(eq(schema.orgMembers.orgId, orgId));
  expect(members.filter(({ role }) => role === "owner")).toHaveLength(1);
});
