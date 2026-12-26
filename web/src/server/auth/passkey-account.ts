import type { NextRequest } from "next/server";
import { REAUTH_WINDOW_MS, isFreshAuth } from "@/server/auth/session";
import { readSessionToken } from "@/server/auth/session-cookie";
import { authed, HttpError } from "@/server/http";
import { enforcePersistentRateLimit, enforceRateLimit } from "@/server/rate-limit";

/** The checks shared by the account settings routes for passkeys. */

export async function passkeyOwner(req: NextRequest) {
  const user = await authed();
  const rateKey = `passkey-account:${user.id}`;
  enforceRateLimit("signIn", rateKey);
  await enforcePersistentRateLimit("signIn", rateKey);
  return { user, token: readSessionToken(req.cookies) ?? "" };
}

/** Adding and removing a way to sign in needs a recent sign-in, as turning on a password does. */
export async function requireFreshForPasskey(token: string, userId: string): Promise<void> {
  if (!(await isFreshAuth(token, Date.now(), userId))) {
    throw new HttpError(
      403,
      `Confirm your sign-in first. Adding or removing a passkey needs a sign-in in the last ${Math.round(REAUTH_WINDOW_MS / 60_000)} minutes.`,
      "reauth_required"
    );
  }
}
