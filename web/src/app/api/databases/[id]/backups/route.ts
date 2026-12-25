import { backupDatabase, listDatabaseBackups } from "@/server/databases";
import { authed, handle, ok } from "@/server/http";
import { enforceRateLimit } from "@/server/rate-limit";

type Ctx = { params: Promise<{ id: string }> };

/** The dumps kept on the server, newest first. */
export const GET = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  enforceRateLimit("sshSession", user.id);
  const { id } = await params;
  return ok(await listDatabaseBackups(user.id, id));
});

/** Dump the database now. */
export const POST = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  enforceRateLimit("sshSession", user.id);
  const { id } = await params;
  return ok(await backupDatabase(user.id, id), 201);
});
