import { eq } from "drizzle-orm";
import { getDb, schema, type Db } from "@/server/db";

/** The environment account remains an administrator for recovery; identify it only by configured id. */
export function instanceAdminId(): string | null {
  return process.env.SECURITY_REPORT_ADMIN_ID?.trim() || null;
}

/** Shared administrator check. Pass the open write transaction as `db` to avoid waiting on its lock. */
export async function isInstanceAdmin(userId: string | null | undefined, db?: Pick<Db, "select">): Promise<boolean> {
  if (!userId) return false;
  const configured = instanceAdminId();
  if (configured && userId === configured) return true;
  const grant = await (db ?? (await getDb()))
    .select({ userId: schema.instanceAdmins.userId })
    .from(schema.instanceAdmins)
    .where(eq(schema.instanceAdmins.userId, userId))
    .get();
  return !!grant;
}
