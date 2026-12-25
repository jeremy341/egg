import { authed, handle, HttpError, ok } from "@/server/http";
import { isInstanceAdmin } from "@/server/admin-identity";
import { backupStatus, offsiteStatus, runBackupNow } from "@/server/backups";
import { listBackups } from "@/server/backup-check";
import { enforceRateLimit } from "@/server/rate-limit";

async function requireInstanceAdmin(userId: string): Promise<void> {
  if (!(await isInstanceAdmin(userId))) {
    throw new HttpError(403, "Only an instance administrator can manage database backups.", "forbidden");
  }
}

export const GET = handle(async () => {
  const user = await authed();
  await requireInstanceAdmin(user.id);
  const response = ok({ status: await backupStatus(), offsite: await offsiteStatus(), runs: await listBackups(20) });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
});

export const POST = handle(async () => {
  const user = await authed();
  await requireInstanceAdmin(user.id);
  enforceRateLimit("adminGrant", user.id);
  const result = await runBackupNow(user.id);
  if (result === null) return ok({ running: true }, 202);
  return ok({ result });
});
