import { z } from "zod";
import { authed, handle, ok, readJson } from "@/server/http";
import { getProjectConnection, replaceProjectConnection } from "@/server/project-connection";
import { enforceRateLimit } from "@/server/rate-limit";

type Ctx = { params: Promise<{ id: string }> };

/** Whether the project's Git connection is the owner's, and which of theirs could replace it. Never a token. */
export const GET = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id } = await params;
  return ok({ connection: await getProjectConnection(user.id, id) });
});

/** Replace the connection with one of the owner's own. Null means the repository is public and needs none. */
export const PUT = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  const { id } = await params;
  const body = await readJson(req, z.object({ connectionId: z.string().min(1).max(64).nullable() }));
  // Each attempt asks the Git provider about the repository.
  enforceRateLimit("connectionReplace", user.id);
  return ok({ connection: await replaceProjectConnection(user.id, id, body.connectionId) });
});
