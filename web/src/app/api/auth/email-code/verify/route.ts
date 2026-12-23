import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { emailCodeAvailable, signInWithEmailCode } from "@/server/auth/email-code";
import { normalizeEmail } from "@/server/auth/password-signin";
import { safeNextPath } from "@/server/auth/redirect";
import { SESSION_COOKIE, createSession, sessionCookieOptions } from "@/server/auth/session";
import { emailCodeSigninEnabled } from "@/server/config";
import { sha256Hex } from "@/server/crypto";
import { HttpError, handle, notFound, readJson } from "@/server/http";
import { LOGIN_ERRORS } from "@/lib/login-errors";
import { clientIp, enforcePersistentRateLimit, enforceRateLimit } from "@/server/rate-limit";
import { SIGNUP_INVITE_COOKIE } from "@/server/signup-invites";
import { emitSecurityEvent } from "@/server/security-events";

const input = z.object({
  email: z.string().max(320),
  code: z.string().max(16),
  /** Where to go after signing in. Only a same-site path is used; the default is the dashboard. */
  next: z.string().max(2048).optional(),
});

/**
 * Spend a sign-in code and start a session for its account. The session is marked as freshly signed in,
 * so it also satisfies the confirmation for sensitive steps. The session this browser had, if any, ends.
 */
export const POST = handle(async (req: NextRequest) => {
  if (!emailCodeSigninEnabled()) throw notFound();
  if (!(await emailCodeAvailable())) {
    throw new HttpError(503, LOGIN_ERRORS.email_code_unavailable, "email_code_unavailable");
  }
  const body = await readJson(req, input);
  const email = normalizeEmail(body.email);
  const digest = sha256Hex(email);
  const ip = clientIp(req.headers);
  const requestKey = ip ?? `email-code-verify:${digest}`;
  const emailKey = `email-code-verify-email:${digest}`;
  enforceRateLimit("signIn", requestKey);
  await enforcePersistentRateLimit("signIn", requestKey);
  enforceRateLimit("signIn", emailKey);
  await enforcePersistentRateLimit("signIn", emailKey);

  let userId: string;
  try {
    userId = await signInWithEmailCode(email, body.code, Date.now(), req.cookies.get(SIGNUP_INVITE_COOKIE)?.value);
  } catch (error) {
    if (error instanceof HttpError && error.code === "email_code_invalid") {
      emitSecurityEvent({ type: "signin.failed" });
    }
    throw error;
  }
  const oldToken = req.cookies.get(SESSION_COOKIE)?.value;
  const session = await createSession(userId, req.headers.get("user-agent"), oldToken, { freshAuth: true });
  emitSecurityEvent({ type: "signin.succeeded", userId });
  const res = NextResponse.json({ signedIn: true, next: safeNextPath(body.next, "/projects") });
  res.cookies.set(SESSION_COOKIE, session.token, sessionCookieOptions(session.expiresAt));
  return res;
});
