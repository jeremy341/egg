import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { EMAIL_CODE_REQUEST_ANSWER, emailCodeAvailable, issueEmailCode } from "@/server/auth/email-code";
import { normalizeEmail } from "@/server/auth/password-signin";
import { passesBotCheck, TURNSTILE_FIELD, TURNSTILE_TOKEN_MAX } from "@/server/bot-protection";
import { emailCodeSigninEnabled } from "@/server/config";
import { sha256Hex } from "@/server/crypto";
import { HttpError, handle, notFound, readJson } from "@/server/http";
import { LOGIN_ERRORS } from "@/lib/login-errors";
import { clientIp, enforcePersistentRateLimit, enforceRateLimit } from "@/server/rate-limit";

const input = z.object({
  email: z.string().max(320),
  /** Turnstile token, required only when TURNSTILE_SECRET_KEY is set. */
  [TURNSTILE_FIELD]: z.string().max(TURNSTILE_TOKEN_MAX).optional(),
});

/** Ask for a sign-in code. Always answers the same way; a code is sent only for a well-formed address. */
export const POST = handle(async (req: NextRequest) => {
  if (!emailCodeSigninEnabled()) throw notFound();
  if (!(await emailCodeAvailable())) {
    throw new HttpError(503, LOGIN_ERRORS.email_code_unavailable, "email_code_unavailable");
  }
  const body = await readJson(req, input);
  const email = normalizeEmail(body.email);
  const digest = sha256Hex(email);
  const ip = clientIp(req.headers);
  const requestKey = ip ?? `email-code-request:${digest}`;
  const emailKey = `email-code-request-email:${digest}`;
  enforceRateLimit("signIn", requestKey);
  await enforcePersistentRateLimit("signIn", requestKey);
  enforceRateLimit("signIn", emailKey);
  await enforcePersistentRateLimit("signIn", emailKey);
  if (!(await passesBotCheck(body[TURNSTILE_FIELD], ip))) {
    throw new HttpError(403, LOGIN_ERRORS.bot_check_failed, "bot_check_failed");
  }
  await issueEmailCode(email);
  return NextResponse.json({ ok: true, message: EMAIL_CODE_REQUEST_ANSWER });
});
