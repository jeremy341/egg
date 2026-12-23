import { NextResponse, type NextRequest } from "next/server";
import { LOGIN_ERRORS } from "@/lib/login-errors";
import { config } from "@/server/config";
import { sha256Hex } from "@/server/crypto";
import { handle } from "@/server/http";
import { isSignupInviteValid, SIGNUP_INVITE_COOKIE } from "@/server/signup-invites";
import { clientIp, enforcePersistentRateLimit, enforceRateLimit } from "@/server/rate-limit";

const INVITE_COOKIE_SECONDS = 15 * 60;

export const GET = handle(async (req: NextRequest) => {
  const token = req.nextUrl.searchParams.get("token");
  const ip = clientIp(req.headers);
  const tokenKey = `signup-invite:${sha256Hex(token ?? "")}`;
  const requestKey = ip ?? tokenKey;
  enforceRateLimit("signIn", requestKey);
  await enforcePersistentRateLimit("signIn", requestKey);
  if (ip) {
    enforceRateLimit("signIn", tokenKey);
    await enforcePersistentRateLimit("signIn", tokenKey);
  }
  if (!(await isSignupInviteValid(token))) {
    const errorUrl = new URL("/login", config().APP_URL);
    errorUrl.searchParams.set("error", "signup_invite_invalid");
    const response = NextResponse.redirect(errorUrl, 303);
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("Referrer-Policy", "no-referrer");
    return response;
  }

  const response = NextResponse.redirect(new URL("/login", config().APP_URL), 303);
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  response.cookies.set(SIGNUP_INVITE_COOKIE, token!, {
    httpOnly: true,
    secure: new URL(config().APP_URL).protocol === "https:",
    sameSite: "lax",
    path: "/",
    maxAge: INVITE_COOKIE_SECONDS,
  });
  return response;
});
