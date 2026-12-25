import { readJsonLimited } from "@/server/body-limit";
import { restoreDatabase } from "@/server/databases";
import { authed, handle, ok } from "@/server/http";
import { enforceRateLimit } from "@/server/rate-limit";

type Ctx = { params: Promise<{ id: string }> };

/** Replace the data with one dump, after dumping the current data. Needs the exact name. */
export const POST = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  enforceRateLimit("sshSession", user.id);
  const { id } = await params;
  const body = await readJsonLimited(req, { fallback: {} });
  return ok(await restoreDatabase(user.id, id, body));
});
