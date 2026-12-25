import { removePasskey, renamePasskey, renamePasskeyInput } from "@/server/auth/passkey";
import { passkeyOwner, requireFreshForPasskey } from "@/server/auth/passkey-account";
import { handle, ok, readJson } from "@/server/http";

type Ctx = { params: Promise<{ id: string }> };

/** Renaming changes only a label, so it does not ask for a recent sign-in. */
export const PATCH = handle<Ctx>(async (req, { params }) => {
  const { user } = await passkeyOwner(req);
  const { name } = await readJson(req, renamePasskeyInput);
  await renamePasskey(user.id, (await params).id, name);
  return ok({ name });
});

export const DELETE = handle<Ctx>(async (req, { params }) => {
  const { user, token } = await passkeyOwner(req);
  await requireFreshForPasskey(token, user.id);
  await removePasskey(user, (await params).id);
  return ok({ ok: true });
});
