import { NextResponse } from "next/server";
import { passkeyCookieName, passkeyCookieOptions, startRegistration } from "@/server/auth/passkey";
import { passkeyOwner, requireFreshForPasskey } from "@/server/auth/passkey-account";
import { handle } from "@/server/http";

/** Step one of adding a passkey: a single-use challenge for this browser and session. */
export const POST = handle(async (req) => {
  const { user, token } = await passkeyOwner(req);
  await requireFreshForPasskey(token, user.id);
  const { options, handle: challenge } = await startRegistration(user, token);
  const res = NextResponse.json(options);
  res.cookies.set(passkeyCookieName(), challenge, passkeyCookieOptions());
  return res;
});
