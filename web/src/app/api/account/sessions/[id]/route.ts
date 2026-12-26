import { readSessionToken } from "@/server/auth/session-cookie";
import { revokeSession } from "@/server/account";
import { authed, handle, ok } from "@/server/http";

type Ctx = { params: Promise<{ id: string }> };

export const DELETE = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  const { id: handle } = await params;
  await revokeSession(user.id, handle, readSessionToken(req.cookies));
  return ok({ ok: true });
});
