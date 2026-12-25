import { z } from "zod";
import { clearBuildCache } from "@/server/build-cache";
import { authed, handle, ok, readJson } from "@/server/http";
import { enforceRateLimit } from "@/server/rate-limit";

type Ctx = { params: Promise<{ id: string }> };

/** The request has to say it means it, so an empty or stray POST removes nothing. */
const body = z.object({ confirm: z.literal(true) }).strict();

/** Remove the unused Docker build cache on one of the signed-in user's servers. */
export const POST = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  const { id } = await params;
  enforceRateLimit("buildCacheClear", user.id);
  await readJson(req, body);
  return ok(await clearBuildCache(user.id, id));
});
