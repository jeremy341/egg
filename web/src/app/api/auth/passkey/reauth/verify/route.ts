import { NextResponse } from "next/server";
import { z } from "zod";
import { audit } from "@/server/audit";
import { expireOauthCookie } from "@/server/auth/oauth-cookie";
import {
  PASSKEY_FAILED,
  authenticationResponse,
  passkeyCookieName,
  takeChallenge,
  verifyAssertion,
} from "@/server/auth/passkey";
import { safeNextPath } from "@/server/auth/redirect";
import { markFreshAuth } from "@/server/auth/session";
import { readSessionToken } from "@/server/auth/session-cookie";
import { HttpError, authed, handle, readJson } from "@/server/http";
import { enforcePersistentRateLimit, enforceRateLimit } from "@/server/rate-limit";

const input = z.object({ response: authenticationResponse, next: z.string().max(2048).optional() });

/** Mark this session as freshly confirmed, once one of the account's own passkeys signs its challenge. */
export const POST = handle(async (req) => {
  const user = await authed();
  const token = readSessionToken(req.cookies) ?? "";
  const rateKey = `passkey-reauth:${user.id}`;
  enforceRateLimit("signIn", rateKey);
  await enforcePersistentRateLimit("signIn", rateKey);
  const body = await readJson(req, input);
  const challenge = await takeChallenge(req.cookies.get(passkeyCookieName())?.value, "reauth", {
    userId: user.id,
    sessionToken: token,
  });
  if (!(await verifyAssertion(body.response, challenge, user.id))) {
    throw new HttpError(403, PASSKEY_FAILED, "passkey_failed");
  }
  await markFreshAuth(token);
  await audit(user.id, "auth.reauth", null, { via: "passkey" });
  const res = NextResponse.json({ confirmed: true, next: safeNextPath(body.next) });
  expireOauthCookie(res, passkeyCookieName());
  return res;
});
