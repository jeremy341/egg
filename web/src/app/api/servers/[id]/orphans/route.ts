import { z } from "zod";
import { authed, handle, ok, readJson } from "@/server/http";
import { requireServerFeature } from "@/server/permission-guards";
import { enforceRateLimit } from "@/server/rate-limit";
import { removeOrphans } from "@/server/inventory";

type Ctx = { params: Promise<{ id: string }> };

const body = z.object({
  /** Unit names (egg-foo.service) or folder names (foo). Each one is validated again on the server. */
  ids: z.array(z.string().max(200)).min(1).max(50),
});

/** Removes only orphaned services and folders; project-owned resources are refused. */
export const POST = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  const { id } = await params;
  // Before the body is validated or SSH is touched.
  await requireServerFeature(user.id, id, "orphanRemoval");
  enforceRateLimit("orphanRemoval", user.id);
  const { ids } = await readJson(req, body);
  return ok({ results: await removeOrphans(user.id, id, ids) });
});
