import { eq } from "drizzle-orm";
import { audit } from "@/server/audit";
import { refreshedEmailColumns } from "@/server/auth/email-proof";
import { assertSignupsEnabled } from "@/server/instance-flags";
import { getDb, schema, withLockRetry } from "@/server/db";
import { newId } from "@/server/crypto";
import type { SessionUser } from "@/server/auth/session";

export type LoginProfile = {
  id: string;
  name: string;
  email: string | null;
  slackId: string | null;
  emailVerified?: boolean;
};

/** Refresh an existing identity, or create it only after the signup policy is satisfied. */
export async function provisionUser(profile: LoginProfile, inviteToken?: string | null): Promise<SessionUser> {
  const db = await getDb();
  const email = profile.email?.trim().toLowerCase().slice(0, 254) ?? null;
  const result = await withLockRetry(() => db.transaction(async (tx) => {
    const existing = await tx.select().from(schema.users)
      .where(eq(schema.users.hackClubId, profile.id)).get();
    if (existing) {
      await tx.update(schema.users).set({
        name: profile.name,
        ...refreshedEmailColumns(email, profile.emailVerified === true),
        slackId: profile.slackId,
      }).where(eq(schema.users.id, existing.id));
      return {
        user: { id: existing.id, name: profile.name, email, hackClubId: existing.hackClubId },
        inviteId: undefined,
      };
    }

    const id = newId();
    const inserted = await tx.insert(schema.users).values({
      id,
      hackClubId: profile.id,
      name: profile.name,
      email,
      slackId: profile.slackId,
      emailVerified: profile.emailVerified === true,
      createdAt: new Date(),
    }).onConflictDoNothing().returning({ id: schema.users.id });
    if (inserted.length === 0) {
      const raced = await tx.select().from(schema.users)
        .where(eq(schema.users.hackClubId, profile.id)).get();
      if (!raced) throw new Error("An identity insert conflicted without a matching account.");
      await tx.update(schema.users).set({
        name: profile.name,
        ...refreshedEmailColumns(email, profile.emailVerified === true),
        slackId: profile.slackId,
      }).where(eq(schema.users.id, raced.id));
      return {
        user: { id: raced.id, name: profile.name, email, hackClubId: raced.hackClubId },
        inviteId: undefined,
      };
    }

    const inviteId = await assertSignupsEnabled({ tx, email, inviteToken, userId: id });
    return { user: { id, name: profile.name, email, hackClubId: profile.id }, inviteId };
  }));

  if (result.inviteId) {
    await audit(result.user.id, "signup_invite.accept", result.inviteId, undefined, { level: "instance" });
  }
  return result.user;
}
