import { createHmac } from "node:crypto";
import { sql } from "drizzle-orm";
import { instanceAdminId } from "@/server/admin-identity";
import { audit } from "@/server/audit";
import { emitSecurityEvent } from "@/server/security-events";
import { config } from "@/server/config";
import { safeEqual } from "@/server/crypto";
import { getDb } from "@/server/db";
import { instanceUnclaimed } from "@/server/instance-flags";
import { HttpError } from "@/server/http";

/**
 * Claiming an instance: the first person to prove they run the server becomes its administrator.
 *
 * Proof is the setup token. It is SETUP_TOKEN from the environment when set. Otherwise it is
 * derived from APP_SECRET, so every process and restart agrees on it with nothing stored, and it
 * is printed to the server log while the instance is unclaimed. Anyone who can read APP_SECRET
 * already controls the instance, so deriving the token from it gives away nothing.
 *
 * An instance is claimable only while it has no administrator at all: no account named by
 * SECURITY_REPORT_ADMIN_ID and no granted administrator. Existing installations that have either
 * are never claimable.
 */
export function setupToken(): string {
  const set = config().SETUP_TOKEN;
  if (set) return set;
  return createHmac("sha256", config().APP_SECRET).update("egg-setup-token-v1").digest("base64url").slice(0, 24);
}

/** Print the token once at start-up while the instance has no administrator. Never throws. */
export async function announceSetupToken(log: (line: string) => void = console.log): Promise<void> {
  try {
    if (!(await instanceUnclaimed())) return;
    const url = `${config().APP_URL.replace(/\/$/, "")}/setup`;
    log(
      `\nEgg has no administrator yet. Sign in, then open ${url} and enter this setup token to claim the instance:\n\n  ${setupToken()}\n`
    );
  } catch {
    // Start-up must not depend on this: the database may not be reachable yet.
  }
}

/**
 * Make `userId` the first administrator, if the token is right and nobody administers the instance.
 * The insert and the emptiness check are one statement, so two people claiming at once cannot both win.
 */
export async function claimInstance(userId: string, token: string): Promise<void> {
  if (instanceAdminId() || !safeEqual(token.trim(), setupToken())) {
    // One answer for a wrong token and an already-claimed instance, so this cannot be used to probe.
    throw new HttpError(403, "The setup token is not right, or this instance already has an administrator.", "forbidden");
  }
  const db = await getDb();
  // granted_at holds milliseconds (a `timestamp_ms` column).
  const now = Date.now();
  const result = await db.run(sql`
    INSERT INTO instance_admins (user_id, granted_by, granted_at)
    SELECT ${userId}, NULL, ${now}
    WHERE NOT EXISTS (SELECT 1 FROM instance_admins)
  `);
  if (result.rowsAffected !== 1) {
    throw new HttpError(403, "The setup token is not right, or this instance already has an administrator.", "forbidden");
  }
  await audit(userId, "instance.claim", userId, undefined, { level: "instance" });
  emitSecurityEvent({ type: "instance.claimed", userId });
}
