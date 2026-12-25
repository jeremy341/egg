import { NextResponse } from "next/server";
import { passkeyCookieName, passkeyCookieOptions, startSignIn } from "@/server/auth/passkey";
import { handle } from "@/server/http";
import { clientIp, enforcePersistentRateLimit, enforceRateLimit } from "@/server/rate-limit";

/** A single-use challenge for signing in. No account is named, so nothing here says who exists. */
export const POST = handle(async (req) => {
  // With no trusted address there is nothing to tell callers apart; the attempt itself is limited per passkey.
  const ip = clientIp(req.headers);
  if (ip) {
    enforceRateLimit("signIn", ip);
    await enforcePersistentRateLimit("signIn", ip);
  }
  const { options, handle: challenge } = await startSignIn();
  const res = NextResponse.json(options);
  res.cookies.set(passkeyCookieName(), challenge, passkeyCookieOptions());
  return res;
});
