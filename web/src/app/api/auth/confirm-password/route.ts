import { NextResponse, type NextRequest } from "next/server";
import { audit } from "@/server/audit";
import { passwordCredential } from "@/server/auth/password-signin";
import { verifyLocalPassword } from "@/server/auth/local-password";
import { SESSION_COOKIE, markFreshAuth, userForSessionToken } from "@/server/auth/session";
import { safeNextPath } from "@/server/auth/redirect";
import { config } from "@/server/config";
import { HttpError, handle } from "@/server/http";
import { readTextLimited } from "@/server/body-limit";
import { enforceRateLimit } from "@/server/rate-limit";

function again(next: string, error: string, headers?: Record<string, string>) {
  const url = new URL("/account/confirm", config().APP_URL);
  url.searchParams.set("next", next);
  url.searchParams.set("error", error);
  return NextResponse.redirect(url, { status: 303, headers });
}

/**
 * Confirm a sign-in again with the account's own password, for accounts that have no
 * outside provider to ask (password accounts), or whose provider is not set up here.
 * Only the signed-in person's own password counts, and wrong guesses are slowed per account.
 */
export const POST = handle(async (req: NextRequest) => {
  const form = new URLSearchParams(await readTextLimited(req, 2048));
  const next = safeNextPath(form.get("next"));
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  const user = token ? await userForSessionToken(token) : null;
  if (!token || !user) return NextResponse.redirect(new URL("/login", config().APP_URL), 303);
  try {
    enforceRateLimit("signIn", `confirm-password:${user.id}`);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    return again(next, "rate_limited", err.headers);
  }
  const credential = await passwordCredential(user.id);
  const password = form.get("password") ?? "";
  if (!credential || !(await verifyLocalPassword(password, credential.passwordHash))) {
    return again(next, "password_invalid");
  }
  await markFreshAuth(token);
  await audit(user.id, "auth.reauth");
  return NextResponse.redirect(new URL(next, config().APP_URL), 303);
});
