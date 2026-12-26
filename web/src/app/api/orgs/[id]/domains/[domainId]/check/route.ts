import { authed, handle, ok } from "@/server/http";
import { checkDomain } from "@/server/org-sso";

type Ctx = { params: Promise<{ id: string; domainId: string }> };

/** Look up the TXT record now. Verifies the domain when it is there. Administrators only. */
export const POST = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id, domainId } = await params;
  return ok(await checkDomain(user.id, id, domainId));
});
