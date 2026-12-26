import { authed, handle, ok } from "@/server/http";
import { readJsonLimited } from "@/server/body-limit";
import { readSessionToken } from "@/server/auth/session-cookie";
import { confirmImport } from "@/server/adoption-import";
type Ctx = { params: Promise<{ id: string; planId: string }> };
export const POST = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  const { id, planId } = await params;
  await confirmImport(user.id, id, planId, await readJsonLimited(req), readSessionToken(req.cookies));
  return ok({ imported: true });
});
