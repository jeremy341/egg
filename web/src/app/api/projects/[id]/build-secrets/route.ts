import { listBuildSecretsForUser } from "@/server/build-secrets";
import { authed, handle, ok } from "@/server/http";

type Ctx = { params: Promise<{ id: string }> };

/** Names and timestamps only. Values are never returned. */
export const GET = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id } = await params;
  return ok({ names: await listBuildSecretsForUser(user.id, id) });
});
