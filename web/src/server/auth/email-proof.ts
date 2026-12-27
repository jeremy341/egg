import { sql } from "drizzle-orm";
import { schema } from "@/server/db";

/**
 * The email columns to write when an identity provider refreshes an account. A provider that does not
 * vouch for an address must not undo a proof Egg made itself, but only for that same address: any other
 * address drops the proof. Evaluated in the update statement, so it cannot race a verification.
 */
export function refreshedEmailColumns(email: string | null, providerVerified: boolean) {
  const proven = sql`${schema.users.emailProven} = ${email}`;
  return {
    email,
    emailVerified: sql<boolean>`CASE WHEN ${proven} THEN 1 ELSE ${providerVerified ? 1 : 0} END`,
    emailProven: sql<string | null>`CASE WHEN ${proven} THEN ${schema.users.emailProven} END`,
  };
}
