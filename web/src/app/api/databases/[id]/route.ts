import { readJsonLimited } from "@/server/body-limit";
import { deleteDatabase, getDatabase, updateDatabase } from "@/server/databases";
import { authed, handle, ok } from "@/server/http";
import { enforceRateLimit } from "@/server/rate-limit";

type Ctx = { params: Promise<{ id: string }> };

export const GET = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id } = await params;
  return ok({ database: await getDatabase(user.id, id) });
});

/** Link or unlink an app, rename its variable, or change the dump schedule. */
export const PATCH = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  enforceRateLimit("sshSession", user.id);
  const { id } = await params;
  const body = await readJsonLimited(req, { fallback: {} });
  return ok({ database: await updateDatabase(user.id, id, body) });
});

/** Needs the exact name. The data volume is kept unless the body says deleteData: true. */
export const DELETE = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  enforceRateLimit("sshSession", user.id);
  const { id } = await params;
  const body = await readJsonLimited(req, { fallback: {} });
  return ok(await deleteDatabase(user.id, id, body));
});
