import { connection, NextResponse, type NextRequest } from "next/server";
import { createAuthRequest } from "@/server/auth/hackclub";
import { createOidcAuthRequest } from "@/server/auth/oidc";
import { passwordCredential } from "@/server/auth/password-signin";
import { SESSION_COOKIE, markFreshAuth, userForSessionToken } from "@/server/auth/session";
import { oauthCookieOptions, oauthStateCookieName } from "@/server/auth/oauth-cookie";
import { safeNextPath } from "@/server/auth/redirect";
import { sha256Hex } from "@/server/crypto";
import { throttleSignIn } from "@/server/auth/throttle";
import { config, emailCodeSigninEnabled, hackClubConfigured, oidcConfigured } from "@/server/config";

/**
 * Confirm the sign-in again, to unlock the terminal and file changes. Only a signed-in
 * session can start this. Each account confirms the way it signs in:
 * - a password account (`pw:`) types its password on /account/confirm;
 * - the local owner (`local:`) types the local password on /account/confirm;
 * - an account that signs in with an emailed code (`em:`) types its password, if it has one, or
 *   confirms with a new code sent to its address on the same page;
 * - an OpenID Connect account (`oidc:`) signs in again at the provider;
 * - a Hack Club account signs in again at Hack Club.
 * When the account's own method is not set up on this installation but it has a
 * password, the password confirms instead. The callbacks check that the same account
 * signed in before marking the session as freshly confirmed.
 */
export async function GET(req: NextRequest) {
  await connection();
  const throttled = throttleSignIn(req);
  if (throttled) return throttled;
  const home = config().APP_URL;
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  const user = token ? await userForSessionToken(token) : null;
  if (!token || !user) return NextResponse.redirect(new URL("/login", home), 303);
  // Only same-site relative paths, so this cannot send people elsewhere.
  const next = safeNextPath(req.nextUrl.searchParams.get("next"));

  const toPassword = () => {
    const url = new URL("/account/confirm", home);
    url.searchParams.set("next", next);
    return NextResponse.redirect(url, 303);
  };
  const notConfigured = () => NextResponse.redirect(new URL("/account?reauth=not_configured", home), 303);
  const state = (s: string, v: string, extra: Record<string, string> = {}) =>
    JSON.stringify({ s, v, p: "reauth", n: next, r: sha256Hex(token), ...extra });

  const id = user.hackClubId;
  if (id.startsWith("pw:")) return toPassword();
  if (id.startsWith("local:")) return toPassword();

  if (id.startsWith("em:")) {
    // The confirmation page offers the code (when email sign-in is set up here) and the password (when one is on).
    if (emailCodeSigninEnabled() || (await passwordCredential(user.id))) return toPassword();
    return notConfigured();
  }

  if (id.startsWith("oidc:")) {
    if (!oidcConfigured()) return (await passwordCredential(user.id)) ? toPassword() : notConfigured();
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

  if (!hackClubConfigured()) {
    // Development sign-in has no outside provider to confirm, so it remains skipped outside production.
    if (config().DEV_LOGIN && process.env.NODE_ENV !== "production") {
      await markFreshAuth(token);
      return NextResponse.redirect(new URL(next, home), 303);
    }
    return (await passwordCredential(user.id)) ? toPassword() : notConfigured();
  }

  const auth = createAuthRequest();
  const res = NextResponse.redirect(auth.url, 303);
  // `r` binds the callback to the session that started the confirmation, so a
  // replayed callback cannot mark a different session as freshly confirmed.
  res.cookies.set(oauthStateCookieName(), state(auth.state, auth.codeVerifier), oauthCookieOptions());
  return res;
}
