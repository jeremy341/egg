import { readJsonLimited } from "@/server/body-limit";
import { deleteBuildSecretForUser, setBuildSecretForUser } from "@/server/build-secrets";
import { authed, handle, ok } from "@/server/http";

type Ctx = { params: Promise<{ id: string; name: string }> };

/** Create or replace one build secret. The value is write-only. */
export const PUT = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  const { id, name } = await params;
  const body = (await readJsonLimited(req, { fallback: {} })) as { value?: unknown } | null;
  return ok({ saved: await setBuildSecretForUser(user.id, id, name, body?.value) });
});

export const DELETE = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id, name } = await params;
  return ok(await deleteBuildSecretForUser(user.id, id, name));
});
