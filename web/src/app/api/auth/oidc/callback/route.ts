import { NextResponse, type NextRequest } from "next/server";
import { OidcError, completeOidcLogin } from "@/server/auth/oidc";
import {
  SESSION_COOKIE,
  createSession,
  markFreshAuth,
  sessionCookieOptions,
  userForSessionToken,
} from "@/server/auth/session";
import { provisionUser } from "@/server/auth/provision-user";
import { SIGNUP_INVITE_COOKIE } from "@/server/signup-invites";
import { HACK_CLUB_STATE_COOKIE, expireOauthCookie, oauthStateCookieName } from "@/server/auth/oauth-cookie";
import { parseOauthCookie, safeNextPath } from "@/server/auth/redirect";
import { throttleSignIn } from "@/server/auth/throttle";
import { audit } from "@/server/audit";
import { config } from "@/server/config";
import { safeEqual, sha256Hex } from "@/server/crypto";
import { emitSecurityEvent } from "@/server/security-events";
import { HttpError } from "@/server/http";
import { clientIp, enforcePersistentRateLimit } from "@/server/rate-limit";

function clearCookies(res: NextResponse) {
  const name = oauthStateCookieName();
  expireOauthCookie(res, HACK_CLUB_STATE_COOKIE, "/api/auth");
  if (name !== HACK_CLUB_STATE_COOKIE) expireOauthCookie(res, HACK_CLUB_STATE_COOKIE);
  expireOauthCookie(res, name);
}

function back(error: string, to = "/login") {
  const url = new URL(to, config().APP_URL);
  url.searchParams.set(to === "/login" ? "error" : "reauth", error);
  const res = NextResponse.redirect(url, 303);
  clearCookies(res);
  return res;
}

/** Finish sign-in or a fresh confirmation with the OpenID Connect provider. */
export async function GET(req: NextRequest) {
  const throttled = throttleSignIn(req);
  if (throttled) return throttled;
  const rateKey = clientIp(req.headers);
  if (rateKey) {
    try {
      await enforcePersistentRateLimit("signIn", rateKey);
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      const url = new URL("/login", config().APP_URL);
      url.searchParams.set("error", "rate_limited");
      return NextResponse.redirect(url, { status: 303, headers: err.headers });
    }
  }

  const params = req.nextUrl.searchParams;
  if (params.get("error")) return back("denied");

  const code = params.get("code");
  const state = params.get("state");
  const name = oauthStateCookieName();
  const cookies = req.cookies.getAll(name);
  const header = req.headers.get("cookie") ?? "";
  const repeated = header.split(";").filter((part) => part.trimStart().startsWith(`${name}=`)).length > 1;
  if (cookies.length > 1 || repeated) return back("state_mismatch");
  const raw = cookies[0]?.value;
  if (!code || !state || !raw) return back("invalid_request");

  const saved = parseOauthCookie(raw);
  if (!saved || saved.k !== "oidc" || !saved.x) return back("invalid_request");
  if (!safeEqual(saved.s, state)) return back("state_mismatch");

  try {
    const confirm = saved.p === "reauth";
    const profile = await completeOidcLogin(code, saved.v, saved.x, { confirm });

    if (confirm) {
      // Confirming again: the same provider account must be the one signed in here.
      const token = req.cookies.get(SESSION_COOKIE)?.value;
      const user = await userForSessionToken(token);
      if (!user || !token || user.hackClubId !== profile.id) return back("mismatch", "/account");
      if (!saved.r || !safeEqual(saved.r, sha256Hex(token))) return back("mismatch", "/account");
      await markFreshAuth(token);
      await audit(user.id, "auth.reauth");
      const res = NextResponse.redirect(new URL(safeNextPath(saved.n), config().APP_URL), 303);
      clearCookies(res);
      return res;
    }

    const user = await provisionUser(profile, req.cookies.get(SIGNUP_INVITE_COOKIE)?.value);
    const session = await createSession(
      user.id,
      req.headers.get("user-agent"),
      req.cookies.get(SESSION_COOKIE)?.value,
      { freshAuth: true }
    );
    emitSecurityEvent({ type: "signin.succeeded", userId: user.id });
    const res = NextResponse.redirect(new URL("/projects", config().APP_URL), 303);
    res.cookies.set(SESSION_COOKIE, session.token, sessionCookieOptions(session.expiresAt));
    clearCookies(res);
    return res;
  } catch (err) {
    if (err instanceof HttpError) {
      if (err.code === "signup_invite_invalid") return back("signup_invite_invalid");
      const res = NextResponse.json({ error: { code: err.code, message: err.message } }, { status: err.status, headers: err.headers });
      clearCookies(res);
      return res;
    }
    if (err instanceof OidcError) {
      console.warn("OpenID Connect sign-in refused:", err.message);
      return back(err.code);
    }
    console.error("OpenID Connect sign-in failed", err);
    return back("login_failed");
  }
}
