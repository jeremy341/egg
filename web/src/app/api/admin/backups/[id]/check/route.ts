import { authed, handle, HttpError, ok } from "@/server/http";
import { isInstanceAdmin } from "@/server/admin-identity";
import { checkBackup } from "@/server/backup-check";
import { rateLimiter } from "@/server/rate-limit";

type Ctx = { params: Promise<{ id: string }> };

/** Restore check of one backup. It reads a temporary copy; it never restores or changes anything. */
export const POST = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  if (!(await isInstanceAdmin(user.id))) {
    throw new HttpError(403, "Only an instance administrator can check database backups.", "forbidden");
  }
  const budget = rateLimiter().check(`backupCheck:${user.id}`, 10, 10 * 60_000);
  if (!budget.allowed) {
    throw new HttpError(429, "Too many backup checks. Try again in a few minutes.", "rate_limited", { "Retry-After": String(budget.retryAfterSeconds) });
  }
  const { id } = await params;
  const check = await checkBackup(user.id, id);
  if (!check) throw new HttpError(409, "Another backup check is still running. Wait for it to finish.", "check_running");
  const response = ok({ check });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
});
