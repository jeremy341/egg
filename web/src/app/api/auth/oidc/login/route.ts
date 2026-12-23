import { connection, NextResponse, type NextRequest } from "next/server";
import { createOidcAuthRequest } from "@/server/auth/oidc";
import { oauthCookieOptions, oauthStateCookieName } from "@/server/auth/oauth-cookie";
import { throttleSignIn } from "@/server/auth/throttle";
import { config, oidcConfigured } from "@/server/config";

/** Start sign-in with the configured OpenID Connect provider. */
export async function GET(req: NextRequest) {
  // Each login needs a fresh state and nonce, so never prerender this route.
  await connection();
  const throttled = throttleSignIn(req);
  if (throttled) return throttled;
  const home = config().APP_URL;
  if (!oidcConfigured()) return NextResponse.redirect(new URL("/login?error=not_configured", home), 303);
  try {
    const auth = await createOidcAuthRequest();
    const res = NextResponse.redirect(auth.url, 303);
    res.cookies.set(
      oauthStateCookieName(),
      JSON.stringify({ s: auth.state, v: auth.codeVerifier, k: "oidc", x: auth.nonce }),
      oauthCookieOptions()
    );
    return res;
  } catch (err) {
    console.error("OpenID Connect sign-in could not start", err);
    return NextResponse.redirect(new URL("/login?error=provider_unreachable", home), 303);
  }
}
