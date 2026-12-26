import { NextResponse, type NextRequest } from "next/server";
import { sql } from "drizzle-orm";
import { audit } from "@/server/audit";
import { hashLocalPassword, localPasswordProblem } from "@/server/auth/local-password";
import { generateRecoveryKey, normalizeEmail, normalizeRecoveryKey } from "@/server/auth/password-signin";
import { createSession } from "@/server/auth/session";
import { readSessionToken, setSessionCookie } from "@/server/auth/session-cookie";
import { passesBotCheck, TURNSTILE_FIELD } from "@/server/bot-protection";
import { config, passwordAccountsEnabled } from "@/server/config";
import { newId, sha256Hex } from "@/server/crypto";
import { getDb, schema, withLockRetry } from "@/server/db";
import { HttpError, handle } from "@/server/http";
import { readTextLimited } from "@/server/body-limit";
import { assertSignupsEnabled } from "@/server/instance-flags";
import { clientIp, enforcePersistentRateLimit, enforceRateLimit } from "@/server/rate-limit";
import { SIGNUP_INVITE_COOKIE } from "@/server/signup-invites";
import { emitSecurityEvent } from "@/server/security-events";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function back(code: string, headers?: Record<string, string>) {
  const url = new URL("/login", config().APP_URL);
  url.searchParams.set("method", "register");
  url.searchParams.set("error", code);
  return NextResponse.redirect(url, { status: 303, headers });
}

function page(recoveryKey: string) {
  // The key is base32 and dashes, so it needs no escaping. It is shown here once and never stored.
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Save your recovery key</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:30rem;margin:12vh auto;padding:0 1rem;color:#1a1a1a}code{display:block;font:600 1.15rem ui-monospace,monospace;letter-spacing:.04em;padding:1rem;border:1px solid #bbb;border-radius:8px;margin:1rem 0;word-break:break-all;user-select:all}a{display:inline-block;margin-top:1rem;padding:.6rem 1rem;border-radius:8px;background:#111;color:#fff;text-decoration:none}@media(prefers-color-scheme:dark){body{background:#111;color:#eee}code{border-color:#555}a{background:#eee;color:#111}}</style></head>
<body><h1>Your account is ready</h1><p>This is your recovery key. If you forget your password, it is the only way back in. Save it somewhere safe now: it is shown once and Egg keeps no copy.</p><code>${recoveryKey}</code><a href="/projects">I have saved it, continue</a></body></html>`;
  return new NextResponse(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

/**
 * Make an account with an email address and a password, for instances with PASSWORD_ACCOUNTS on.
 * The account is a normal Egg user whose sign-in identity (`hackClubId`) starts with `pw:`. It gets a recovery key, shown once.
 */
export const POST = handle(async (req: NextRequest) => {
  if (!passwordAccountsEnabled()) return back("registration_off");
  const form = new URLSearchParams(await readTextLimited(req, 4096));
  const email = normalizeEmail(form.get("email"));
  const name = (form.get("name") ?? "").trim().slice(0, 80);
  const password = form.get("password") ?? "";
  const ip = clientIp(req.headers);
  try {
    const rateKey = ip ?? sha256Hex(email);
    enforceRateLimit("signIn", rateKey);
    await enforcePersistentRateLimit("signIn", rateKey);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    return back("rate_limited", err.headers);
  }
  // After the rate limit, so bot checks that reach Cloudflare are bounded too. Unset keys make this a no-op.
  if (!(await passesBotCheck(form.get(TURNSTILE_FIELD), ip))) return back("bot_check_failed");
  if (!EMAIL.test(email) || !name) return back("invalid_details");
  if (password !== (form.get("confirmPassword") ?? "")) return back("password_mismatch");
  if (localPasswordProblem(password)) return back("password_weak");
  const recoveryKey = generateRecoveryKey();
  const [passwordHash, recoveryKeyHash] = await Promise.all([
    hashLocalPassword(password),
    hashLocalPassword(normalizeRecoveryKey(recoveryKey)),
  ]);
  const db = await getDb();
  const userId = newId();
  const now = new Date();
  let consumedInviteId: string | undefined;
  let created: boolean;
  try {
    created = await withLockRetry(() => db.transaction(async (tx) => {
      // Sign-in finds an account by email, so one address belongs to one account.
      const taken = await tx
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(sql`lower(${schema.users.email}) = ${email}`)
        .limit(1)
        .get();
      if (taken) return false;
      await tx.insert(schema.users).values({ id: userId, hackClubId: `pw:${userId}`, name, email, emailVerified: false, createdAt: now });
      consumedInviteId = await assertSignupsEnabled({
        tx,
        email,
        inviteToken: req.cookies.get(SIGNUP_INVITE_COOKIE)?.value,
        userId,
      });
      await tx.insert(schema.localAuthCredentials).values({ id: newId(), userId, passwordHash, recoveryKeyHash, createdAt: now, updatedAt: now });
      return true;
    }));
  } catch (err) {
    if (err instanceof HttpError && err.code === "signup_invite_invalid") return back("signup_invite_invalid");
    if (err instanceof HttpError && err.code === "forbidden") return back("signups_closed");
    throw err;
  }
  if (!created) return back("email_taken");

  await audit(userId, "account.register");
  emitSecurityEvent({ type: "account.registered", userId });
  if (consumedInviteId) await audit(userId, "signup_invite.accept", consumedInviteId, undefined, { level: "instance" });
  const session = await createSession(userId, req.headers.get("user-agent"), readSessionToken(req.cookies), { freshAuth: true });
  emitSecurityEvent({ type: "signin.succeeded", userId });
  const res = page(recoveryKey);
  setSessionCookie(res, session);
  return res;
});
