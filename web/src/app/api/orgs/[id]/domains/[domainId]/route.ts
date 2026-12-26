import { authed, handle, ok } from "@/server/http";
import { removeDomain } from "@/server/org-sso";

type Ctx = { params: Promise<{ id: string; domainId: string }> };

/** Remove a claimed domain. Administrators only. Its members stop being held to SSO. */
export const DELETE = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id, domainId } = await params;
  await removeDomain(user.id, id, domainId);
  return ok({ ok: true });
});
