import { connection, NextResponse, type NextRequest } from "next/server";
import { createAuthRequest } from "@/server/auth/hackclub";
import { createOidcAuthRequest } from "@/server/auth/oidc";
import { hasPasskey, passkeysAvailable } from "@/server/auth/passkey";
import { reauthMethod } from "@/server/auth/reauth";
import { markFreshAuth, userForSessionToken } from "@/server/auth/session";
import { readSessionToken } from "@/server/auth/session-cookie";
import { oauthCookieOptions, oauthStateCookieName } from "@/server/auth/oauth-cookie";
import { safeNextPath } from "@/server/auth/redirect";
import { sha256Hex } from "@/server/crypto";
import { throttleSignIn } from "@/server/auth/throttle";
import { config } from "@/server/config";

/** Reauthentication callbacks must confirm the same account before refreshing the session. */
export async function GET(req: NextRequest) {
  await connection();
  const throttled = throttleSignIn(req);
  if (throttled) return throttled;
  const home = config().APP_URL;
  const token = readSessionToken(req.cookies);
  const user = token ? await userForSessionToken(token) : null;
  if (!token || !user) return NextResponse.redirect(new URL("/login", home), 303);
  // Only same-site relative paths, so this cannot send people elsewhere.
  const next = safeNextPath(req.nextUrl.searchParams.get("next"));

  const toPage = () => {
    const url = new URL("/account/confirm", home);
    url.searchParams.set("next", next);
    return NextResponse.redirect(url, 303);
  };
  const state = (s: string, v: string, extra: Record<string, string> = {}) =>
    JSON.stringify({ s, v, p: "reauth", n: next, r: sha256Hex(token), ...extra });

  // Someone with a passkey chooses on the confirmation page; `method=account` goes straight to their usual sign-in.
  if (req.nextUrl.searchParams.get("method") !== "account" && passkeysAvailable() && (await hasPasskey(user.id))) {
    return toPage();
  }

  const method = await reauthMethod(user);
  if (method === "page") return toPage();
  if (method === "none") return NextResponse.redirect(new URL("/account?reauth=not_configured", home), 303);

  if (method === "dev") {
    await markFreshAuth(token);
    return NextResponse.redirect(new URL(next, home), 303);
  }

  if (method === "oidc") {
    try {
      const auth = await createOidcAuthRequest({ confirm: true });
      const res = NextResponse.redirect(auth.url, 303);
      res.cookies.set(oauthStateCookieName(), state(auth.state, auth.codeVerifier, { k: "oidc", x: auth.nonce }), oauthCookieOptions());
      return res;
    } catch (err) {
      console.error("OpenID Connect confirmation could not start", err);
      return NextResponse.redirect(new URL("/account?reauth=provider_unreachable", home), 303);
    }
  }

  const auth = createAuthRequest();
  const res = NextResponse.redirect(auth.url, 303);
  // `r` binds the callback to the session that started the confirmation, so a
  // replayed callback cannot mark a different session as freshly confirmed.
  res.cookies.set(oauthStateCookieName(), state(auth.state, auth.codeVerifier), oauthCookieOptions());
  return res;
}
