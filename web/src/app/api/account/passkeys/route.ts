import { NextResponse } from "next/server";
import { expireOauthCookie } from "@/server/auth/oauth-cookie";
import { finishRegistration, newPasskeyInput, passkeyCookieName } from "@/server/auth/passkey";
import { passkeyOwner, requireFreshForPasskey } from "@/server/auth/passkey-account";
import { handle, readJson } from "@/server/http";

/** Step two of adding a passkey: check what the device signed and store its public key. */
export const POST = handle(async (req) => {
  const { user, token } = await passkeyOwner(req);
  await requireFreshForPasskey(token, user.id);
  const input = await readJson(req, newPasskeyInput);
  const passkey = await finishRegistration(user, token, req.cookies.get(passkeyCookieName())?.value, input);
  const res = NextResponse.json({ passkey }, { status: 201 });
  expireOauthCookie(res, passkeyCookieName());
  return res;
});
