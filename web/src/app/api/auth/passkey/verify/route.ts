import { NextResponse } from "next/server";
import { z } from "zod";
import { expireOauthCookie } from "@/server/auth/oauth-cookie";
import {
  PASSKEY_FAILED,
  authenticationResponse,
  passkeyCookieName,
  stillHeld,
  takeChallenge,
  verifyAssertion,
} from "@/server/auth/passkey";
import { SESSION_COOKIE, createSession, deleteSession, sessionCookieOptions } from "@/server/auth/session";
import { sha256Hex } from "@/server/crypto";
import { HttpError, handle, readJson } from "@/server/http";
import { clientIp, enforcePersistentRateLimit, enforceRateLimit } from "@/server/rate-limit";
import { emitSecurityEvent } from "@/server/security-events";

const input = z.object({ response: authenticationResponse });

function refused(): never {
  emitSecurityEvent({ type: "signin.failed" });
  throw new HttpError(403, PASSKEY_FAILED, "passkey_failed");
}

/**
 * Sign in with a signed challenge. The passkey is checked with a PIN or biometric on the device, so the new
 * session counts as freshly signed in. The session this browser had, if any, ends.
 */
export const POST = handle(async (req) => {
  const { response } = await readJson(req, input);
  const ip = clientIp(req.headers);
  if (ip) {
    enforceRateLimit("signIn", ip);
    await enforcePersistentRateLimit("signIn", ip);
  }
  const credentialKey = `passkey:${sha256Hex(response.id)}`;
  enforceRateLimit("signIn", credentialKey);
  await enforcePersistentRateLimit("signIn", credentialKey);

  const challenge = await takeChallenge(req.cookies.get(passkeyCookieName())?.value, "login");
  const passkey = await verifyAssertion(response, challenge);
  if (!passkey) refused();

  const oldToken = req.cookies.get(SESSION_COOKIE)?.value;
  const session = await createSession(passkey.userId, req.headers.get("user-agent"), undefined, { freshAuth: true });
  // A removal that landed while we were checking wins.
  if (!(await stillHeld(passkey.userId, passkey.id))) {
    await deleteSession(session.token);
    refused();
  }
  await deleteSession(oldToken);
  emitSecurityEvent({ type: "signin.succeeded", userId: passkey.userId });
  const res = NextResponse.json({ signedIn: true, next: "/projects" });
  res.cookies.set(SESSION_COOKIE, session.token, sessionCookieOptions(session.expiresAt));
  expireOauthCookie(res, passkeyCookieName());
  return res;
});
