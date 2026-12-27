import type { NextRequest } from "next/server";
import { isInstanceAdmin } from "@/server/admin-identity";
import { isFreshAuth } from "@/server/auth/session";
import { readSessionToken } from "@/server/auth/session-cookie";
import { HttpError } from "@/server/http";

/** For administration routes: the signed-in account must administer the instance, checked here and not only in the screen. */
export async function requireAdminRequest(userId: string): Promise<void> {
  if (!(await isInstanceAdmin(userId))) {
    throw new HttpError(403, "Only an instance administrator can do this.", "forbidden");
  }
}

/** The same, for a change: the sign-in must also be fresh. */
export async function requireFreshAdminRequest(req: NextRequest, userId: string): Promise<void> {
  await requireAdminRequest(userId);
  if (!(await isFreshAuth(readSessionToken(req.cookies), Date.now(), userId))) {
    throw new HttpError(403, "Sign in again to change instance settings.", "reauth_required");
  }
}
