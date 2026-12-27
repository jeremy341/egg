import { requireFreshAdminRequest } from "@/server/admin-request";
import { authed, handle, ok } from "@/server/http";
import { readJsonLimited } from "@/server/body-limit";
import { resolveImport } from "@/server/adoption-import";
type Ctx = { params: Promise<{ planId: string }> };
export const POST = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  await requireFreshAdminRequest(req, user.id);
  const { planId } = await params;
  await resolveImport(user.id, planId, await readJsonLimited(req));
  return ok({ resolved: true });
});
