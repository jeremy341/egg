import { copyDatabaseOffsite, listOffsiteCopies } from "@/server/databases";
import { authed, handle, ok } from "@/server/http";
import { enforceRateLimit } from "@/server/rate-limit";

type Ctx = { params: Promise<{ id: string }> };

/** The database's copies in S3, and whether the storage is set up. */
export const GET = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id } = await params;
  return ok(await listOffsiteCopies(user.id, id));
});

/** Copy the server's dumps that are not in S3 yet. */
export const POST = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  enforceRateLimit("sshSession", user.id);
  const { id } = await params;
  return ok(await copyDatabaseOffsite(user.id, id));
});
