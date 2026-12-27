import { and, asc, eq, inArray, ne, or } from "drizzle-orm";
import { schema, type Db } from "@/server/db";
import type { OrgRole } from "@/server/db/schema";
import { HttpError } from "@/server/http";
import { isLastInstanceAdmin } from "@/server/instance-admins";

type OwnedOrganization = { id: string; name: string; successor: { userId: string; role: OrgRole } | null; others: number };

/** Who takes over each organization the account owns: an owner, else an admin, else a member. Never a guest. */
async function ownedOrganizations(tx: Pick<Db, "select">, userId: string): Promise<OwnedOrganization[]> {
  const owned = await tx.select({ id: schema.organizations.id, name: schema.organizations.name })
    .from(schema.organizations).where(eq(schema.organizations.ownerId, userId));
  const result: OwnedOrganization[] = [];
  for (const organization of owned) {
    const others = await tx.select({ userId: schema.orgMembers.userId, role: schema.orgMembers.role })
      .from(schema.orgMembers)
      .where(and(eq(schema.orgMembers.orgId, organization.id), ne(schema.orgMembers.userId, userId)))
      .orderBy(asc(schema.orgMembers.createdAt), asc(schema.orgMembers.userId));
    const successor = (["owner", "admin", "member"] as const)
      .map((role) => others.find((member) => member.role === role))
      .find((member) => member !== undefined) ?? null;
    result.push({ ...organization, successor, others: others.length });
  }
  return result;
}

/** Check before cleanup starts and again in the transaction that removes the account. */
export async function assertAccountErasureAllowed(tx: Pick<Db, "select">, userId: string): Promise<void> {
  const adoption = await tx.select({ id: schema.adoptionPlans.id }).from(schema.adoptionPlans)
    .where(and(eq(schema.adoptionPlans.userId, userId), eq(schema.adoptionPlans.state, "executing"))).get();
  if (adoption) throw new HttpError(409, "Finish the app cutover before deleting account records.", "adoption_in_progress");
  if (await isLastInstanceAdmin(userId, tx)) {
    throw new HttpError(409, "That is the last administrator. Make someone else an administrator first.", "conflict");
  }
  const stranded = (await ownedOrganizations(tx, userId)).find((o) => o.others > 0 && !o.successor);
  if (stranded) {
    throw new HttpError(409, `Only guests would be left in ${stranded.name}, and a guest cannot own an organization. Make someone a member or admin, or remove the guests, first.`, "conflict");
  }
}

/** Remove account data atomically, after any required remote cleanup has finished. */
export async function eraseAccountRecords(tx: Pick<Db, "select" | "update" | "delete">, userId: string): Promise<void> {
  await assertAccountErasureAllowed(tx, userId);

  const account = await tx.select({ email: schema.users.email }).from(schema.users)
    .where(eq(schema.users.id, userId)).get();
  if (account?.email) {
    await tx.delete(schema.emailLoginCodes).where(eq(schema.emailLoginCodes.email, account.email));
  }

  await tx.delete(schema.emailVerificationCodes).where(eq(schema.emailVerificationCodes.userId, userId));

  // Login links for other accounts may have been issued by this user. Keep those links working, but remove
  // the deleted account id from their non-FK creator field. Links addressed to this account cascade below.
  await tx.update(schema.loginLinks).set({ createdBy: "deleted" })
    .where(eq(schema.loginLinks.createdBy, userId));

  // Projects can restrict deletion of provider and registry credentials, and hold their organization, so
  // remove owned projects first.
  await tx.delete(schema.projects).where(eq(schema.projects.userId, userId));

  // An organization requires an owner. Promote a remaining member before deleting the old owner; an empty
  // organization goes away, and any project still in it stays with its own user.
  for (const organization of await ownedOrganizations(tx, userId)) {
    const { successor } = organization;
    if (!successor) {
      // The database column has no ON DELETE SET NULL, so detach by hand.
      await tx.update(schema.projects).set({ orgId: null }).where(eq(schema.projects.orgId, organization.id));
      await tx.delete(schema.organizations).where(eq(schema.organizations.id, organization.id));
      continue;
    }
    if (successor.role !== "owner") {
      await tx.update(schema.orgMembers).set({ role: "owner" }).where(and(
        eq(schema.orgMembers.orgId, organization.id),
        eq(schema.orgMembers.userId, successor.userId),
      ));
    }
    await tx.update(schema.organizations).set({ ownerId: successor.userId, updatedAt: new Date() })
      .where(eq(schema.organizations.id, organization.id));
  }

  // Both API tokens and OAuth access tokens can leave cached API responses.
  const apiTokenIds = tx.select({ id: schema.apiTokens.id }).from(schema.apiTokens)
    .where(eq(schema.apiTokens.userId, userId));
  const oauthTokenIds = tx.select({ id: schema.oauthTokens.id }).from(schema.oauthTokens)
    .where(eq(schema.oauthTokens.userId, userId));
  await tx.delete(schema.idempotencyKeys).where(or(
    inArray(schema.idempotencyKeys.scope, apiTokenIds),
    inArray(schema.idempotencyKeys.scope, oauthTokenIds),
  ));

  // Keep another actor's audit event, but remove this account id if it was its target.
  await tx.update(schema.auditLog).set({ target: "Deleted account" })
    .where(eq(schema.auditLog.target, userId));
  await tx.delete(schema.auditLog).where(eq(schema.auditLog.userId, userId));
  await tx.delete(schema.users).where(eq(schema.users.id, userId));
}
