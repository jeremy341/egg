import { and, eq, gt } from "drizzle-orm";
import { sha256Hex } from "@/server/crypto";
import { schema, type Db } from "@/server/db";
import { HttpError } from "@/server/http";

/**
 * For a write that outlives the session making it, such as a passkey or an access token: call this inside the
 * write's transaction. A password reset ends the sessions before it clears those, so a request that was already
 * past its sign-in check when the reset ran is refused here instead of leaving something behind.
 */
export async function assertSessionLive(tx: Pick<Db, "select">, userId: string, token: string): Promise<void> {
  const live = await tx
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(and(
      eq(schema.sessions.id, sha256Hex(token)),
      eq(schema.sessions.userId, userId),
      gt(schema.sessions.expiresAt, new Date()),
    ))
    .get();
  if (!live) throw new HttpError(401, "Sign in required", "unauthorized");
}
