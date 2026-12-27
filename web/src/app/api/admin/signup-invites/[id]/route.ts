import type { NextRequest } from "next/server";
import { requireFreshAdminRequest } from "@/server/admin-request";
import { authed, handle, ok } from "@/server/http";
import { revokeSignupInvite } from "@/server/signup-invites";
import { enforceRateLimit } from "@/server/rate-limit";

export const DELETE = handle(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const user = await authed();
  enforceRateLimit("adminGrant", user.id);
  await requireFreshAdminRequest(req, user.id);
  const { id } = await params;
  return ok(await revokeSignupInvite(user.id, id));
});
