import { NextResponse, type NextRequest } from "next/server";
import { audit } from "@/server/audit";
import { decoyPasswordHash, passwordCredential } from "@/server/auth/password-signin";
import { localCredential } from "@/server/auth/local-credential";
import { verifyLocalPassword } from "@/server/auth/local-password";
import { markFreshAuth, userForSessionToken } from "@/server/auth/session";
import { readSessionToken } from "@/server/auth/session-cookie";
import { safeNextPath } from "@/server/auth/redirect";
import { config } from "@/server/config";
import { HttpError, handle } from "@/server/http";
import { readTextLimited } from "@/server/body-limit";
import { enforcePersistentRateLimit, enforceRateLimit } from "@/server/rate-limit";

function again(next: string, error: string, headers?: Record<string, string>) {
  const url = new URL("/account/confirm", config().APP_URL);
  url.searchParams.set("next", next);
  url.searchParams.set("error", error);
  return NextResponse.redirect(url, { status: 303, headers });
}

/** Password confirmations are rate-limited per account to slow guessing. */
export const POST = handle(async (req: NextRequest) => {
  const form = new URLSearchParams(await readTextLimited(req, 2048));
  const next = safeNextPath(form.get("next"));
  const token = readSessionToken(req.cookies);
  const user = token ? await userForSessionToken(token) : null;
  if (!token || !user) return NextResponse.redirect(new URL("/login", config().APP_URL), 303);
  try {
    const rateKey = `confirm-password:${user.id}`;
    enforceRateLimit("signIn", rateKey);
    await enforcePersistentRateLimit("signIn", rateKey);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    return again(next, "rate_limited", err.headers);
  }
  const credential =
    user.hackClubId === "local:owner" ? await localCredential() : await passwordCredential(user.id);
  const password = form.get("password") ?? "";
  const passwordHash = credential?.passwordHash ?? (await decoyPasswordHash());
  const accepted = await verifyLocalPassword(password, passwordHash);
  if (!credential || !accepted) {
    return again(next, "password_invalid");
  }
  await markFreshAuth(token);
  await audit(user.id, "auth.reauth");
  return NextResponse.redirect(new URL(next, config().APP_URL), 303);
});
