import type { NextResponse } from "next/server";
import { appServedOverHttps } from "@/server/auth/oauth-cookie";

/**
 * Over HTTPS the session cookie is `__Host-egg_session`, so a sibling subdomain cannot plant one.
 * Sessions created before that kept the plain name; they stay valid until they expire. Tokens issued
 * since carry a prefix and are refused under the plain name, so a planted new sign-in is useless.
 */
export const SESSION_COOKIE = "egg_session";
export const HOST_SESSION_COOKIE = "__Host-egg_session";
export const HOST_TOKEN_PREFIX = "h.";

type CookieJar = { get(name: string): { value: string } | undefined };

export function sessionCookieName(): string {
  return appServedOverHttps() ? HOST_SESSION_COOKIE : SESSION_COOKIE;
}

export function readSessionToken(jar: CookieJar): string | undefined {
  const plain = jar.get(SESSION_COOKIE)?.value;
  if (!appServedOverHttps()) return plain;
  return jar.get(HOST_SESSION_COOKIE)?.value || (plain?.startsWith(HOST_TOKEN_PREFIX) ? undefined : plain);
}

export function sessionCookieOptions(expires: Date) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    expires,
  };
}

/** __Host- is refused by the browser without Secure. */
const forResponse = (expires: Date) => {
  const options = sessionCookieOptions(expires);
  return { ...options, secure: options.secure || appServedOverHttps() };
};

const expired = () => ({ ...forResponse(new Date(0)), maxAge: 0 });

export function setSessionCookie(res: NextResponse, session: { token: string; expiresAt: Date }) {
  res.cookies.set(sessionCookieName(), session.token, forResponse(session.expiresAt));
  if (appServedOverHttps()) res.cookies.set(SESSION_COOKIE, "", expired());
}

export function clearSessionCookie(res: NextResponse) {
  res.cookies.set(SESSION_COOKIE, "", expired());
  if (appServedOverHttps()) res.cookies.set(HOST_SESSION_COOKIE, "", expired());
}
