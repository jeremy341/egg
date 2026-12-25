import { NextResponse } from "next/server";
import { passkeyCookieName, passkeyCookieOptions, startReauth } from "@/server/auth/passkey";
import { SESSION_COOKIE } from "@/server/auth/session";
import { authed, handle } from "@/server/http";
import { enforcePersistentRateLimit, enforceRateLimit } from "@/server/rate-limit";

/** A single-use challenge to confirm the signed-in account with one of its own passkeys. */
export const POST = handle(async (req) => {
  const user = await authed();
  const rateKey = `passkey-reauth:${user.id}`;
  enforceRateLimit("signIn", rateKey);
  await enforcePersistentRateLimit("signIn", rateKey);
  const { options, handle: challenge } = await startReauth(user, req.cookies.get(SESSION_COOKIE)?.value ?? "");
  const res = NextResponse.json(options);
  res.cookies.set(passkeyCookieName(), challenge, passkeyCookieOptions());
  return res;
});
