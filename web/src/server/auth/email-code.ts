import { randomInt } from "node:crypto";
import { and, count, desc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { audit } from "@/server/audit";
import { emitSecurityEvent } from "@/server/security-events";
import { normalizeEmail } from "@/server/auth/password-signin";
import { emailCodeSigninEnabled } from "@/server/config";
import { keyedDigestHex, newId, safeEqual } from "@/server/crypto";
import { getDb, schema, withLockRetry } from "@/server/db";
import { HttpError } from "@/server/http";
import { LOGIN_ERRORS } from "@/lib/login-errors";
import { assertSignupsEnabled } from "@/server/instance-flags";
import { mailConfigured, sendMail } from "@/server/mail";
import { getSmtpSettings, sendMail as sendSmtpMail, SmtpSendError } from "@/server/smtp";

/**
 * Sign in with a six-digit code sent to an email address. No outside identity provider is involved.
 *
 * - A code is valid for ten minutes and works once.
 * - Only a keyed digest of the code is stored, bound to its address, so a copy of the database does not
 *   reveal codes. The code is compared in constant time.
 * - After five wrong guesses the code is burned and a new one must be requested.
 * - A new code retires the older ones for the same address, so at most one code is live per address.
 * - Accounts are `em:` accounts, found by a verified address. An address held by any other kind of account
 *   is never merged with it: the sign-in is refused instead.
 */

export const EMAIL_CODE_TTL_MS = 10 * 60_000;
export const EMAIL_CODE_MAX_WRONG_GUESSES = 5;
/**
 * At most this many codes are issued per address in an hour, counted in the database so it holds across
 * restarts and processes. With five guesses per code, an attacker gets at most 25 guesses an hour per address
 * (25 in 10^6), however many requests they send.
 */
export const EMAIL_CODE_MAX_PER_HOUR = 5;
const HOUR_MS = 60 * 60_000;
/** Expired and spent rows are kept this long, then removed on the next request for a code. */
const EMAIL_CODE_KEEP_MS = 24 * 60 * 60_000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const EMAIL_CODE_FORMAT = /^\d{6}$/;

/** The same answer for every address: whether it has an account, and whether the mail came, is never said. */
export const EMAIL_CODE_REQUEST_ANSWER = "If this address can sign in, a code is on its way. It is valid for 10 minutes.";

/** A uniformly random six-digit code, zero-padded. */
export function generateEmailCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

/** Keyed digest of one code for one address. The address is part of the input, so a code cannot be moved to another address. */
function codeDigest(email: string, code: string): string {
  return keyedDigestHex("email-sign-in-code", `${email}\n${code}`);
}

/**
 * True when the flag is on and a mail transport exists: EMAIL_WEBHOOK_URL, or the instance SMTP
 * settings. Without a transport the flag alone does nothing.
 */
export async function emailCodeAvailable(): Promise<boolean> {
  if (!emailCodeSigninEnabled()) return false;
  if (mailConfigured()) return true;
  return (await getSmtpSettings()) !== null;
}

/** Hand one code to the instance's mail transport. Returns false if nothing delivered it. Never logs the code. */
async function deliverCode(email: string, code: string): Promise<boolean> {
  const subject = "Your Egg sign-in code";
  const text =
    `Your Egg sign-in code is ${code}.\n\n` +
    "It works once and expires in 10 minutes. If you did not ask for it, ignore this email: nobody can sign in without the code.\n";
  if (mailConfigured()) return sendMail({ to: email, subject, text });
  const settings = await getSmtpSettings();
  if (!settings) return false;
  try {
    await sendSmtpMail(settings, email, subject, text);
    return true;
  } catch (err) {
    console.warn("sign-in code email failed", err instanceof SmtpSendError ? err.code : "error");
    return false;
  }
}

/**
 * Step one: make a new code for this address, retire the older ones and send it. Returns nothing, so
 * the caller answers the same way whether or not an account exists or the mail arrived.
 */
export async function issueEmailCode(rawEmail: string, now = Date.now()): Promise<void> {
  const email = normalizeEmail(rawEmail);
  if (!EMAIL_RE.test(email)) return;
  const code = generateEmailCode();
  const db = await getDb();
  const recent = await db
    .select({ n: count() })
    .from(schema.emailLoginCodes)
    .where(and(eq(schema.emailLoginCodes.email, email), gt(schema.emailLoginCodes.createdAt, new Date(now - HOUR_MS))))
    .get();
  // Over the hourly cap: do nothing, and the caller still answers exactly as it does for any other request.
  if ((recent?.n ?? 0) >= EMAIL_CODE_MAX_PER_HOUR) return;
  await withLockRetry(() =>
    db.transaction(async (tx) => {
      await tx
        .update(schema.emailLoginCodes)
        .set({ usedAt: new Date(now) })
        .where(and(eq(schema.emailLoginCodes.email, email), isNull(schema.emailLoginCodes.usedAt)));
      await tx
        .delete(schema.emailLoginCodes)
        .where(lt(schema.emailLoginCodes.expiresAt, new Date(now - EMAIL_CODE_KEEP_MS)));
      await tx.insert(schema.emailLoginCodes).values({
        id: newId(),
        email,
        codeHash: codeDigest(email, code),
        expiresAt: new Date(now + EMAIL_CODE_TTL_MS),
        attempts: 0,
        createdAt: new Date(now),
      });
    })
  );
  await deliverCode(email, code);
}

/**
 * Step two, the check: spend the live code for this address if the guess is right. Every failure (no
 * live code, expired, burned, already used, wrong) returns false, so callers cannot tell them apart.
 * A wrong guess counts against the code; the fifth one burns it.
 */
export async function spendEmailCode(rawEmail: string, rawCode: string, now = Date.now()): Promise<boolean> {
  const email = normalizeEmail(rawEmail);
  const code = rawCode.replace(/\s+/g, "");
  if (!EMAIL_RE.test(email) || !EMAIL_CODE_FORMAT.test(code)) return false;
  const db = await getDb();
  const row = await db
    .select()
    .from(schema.emailLoginCodes)
    .where(
      and(
        eq(schema.emailLoginCodes.email, email),
        isNull(schema.emailLoginCodes.usedAt),
        gt(schema.emailLoginCodes.expiresAt, new Date(now))
      )
    )
    .orderBy(desc(schema.emailLoginCodes.createdAt))
    .limit(1)
    .get();
  if (!row) return false;

  // Claim one guess first, in one statement, and compare only if the claim succeeded. Parallel guesses
  // therefore cannot all read "0 attempts so far": at most five get to compare, however many arrive at once.
  const claimed = await withLockRetry(() =>
    db
      .update(schema.emailLoginCodes)
      .set({ attempts: sql`${schema.emailLoginCodes.attempts} + 1` })
      .where(
        and(
          eq(schema.emailLoginCodes.id, row.id),
          isNull(schema.emailLoginCodes.usedAt),
          lt(schema.emailLoginCodes.attempts, EMAIL_CODE_MAX_WRONG_GUESSES)
        )
      )
      .returning({ attempts: schema.emailLoginCodes.attempts })
  );
  if (claimed.length !== 1) return false;

  if (safeEqual(row.codeHash, codeDigest(email, code))) {
    // The claim is conditional, so two requests racing with the same right code cannot both succeed.
    const spent = await withLockRetry(() =>
      db
        .update(schema.emailLoginCodes)
        .set({ usedAt: new Date(now) })
        .where(and(eq(schema.emailLoginCodes.id, row.id), isNull(schema.emailLoginCodes.usedAt)))
        .returning({ id: schema.emailLoginCodes.id })
    );
    return spent.length === 1;
  }

  // Wrong guess: the fifth one burns the code.
  if (claimed[0].attempts >= EMAIL_CODE_MAX_WRONG_GUESSES) {
    await withLockRetry(() =>
      db
        .update(schema.emailLoginCodes)
        .set({ usedAt: new Date(now) })
        .where(and(eq(schema.emailLoginCodes.id, row.id), isNull(schema.emailLoginCodes.usedAt)))
    );
  }
  return false;
}

/**
 * The `em:` account for a verified address. Creates it only when the signup policy allows.
 * An address held by an account of any other kind is refused, never merged.
 */
export async function emailAccountUserId(email: string, inviteToken?: string | null): Promise<string> {
  const db = await getDb();
  const sameAddress = sql`lower(${schema.users.email}) = ${email}`;
  const emailAccount = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(and(sameAddress, sql`substr(${schema.users.hackClubId}, 1, 3) = 'em:'`))
    .limit(1)
    .get();
  if (emailAccount) return emailAccount.id;

  // Only an address another account has VERIFIED is "in use". An unverified claim (a password account made
  // with someone else's address, say) must not lock the real owner out of signing in by code.
  const verified = sql`${sameAddress} AND ${schema.users.emailVerified} = 1`;
  const anyAccount = await db.select({ id: schema.users.id }).from(schema.users).where(verified).limit(1).get();
  if (anyAccount) throw new HttpError(409, LOGIN_ERRORS.email_in_use, "email_in_use");

  const id = newId();
  const now = new Date();
  const created = await withLockRetry(() => db.transaction(async (tx) => {
    const raced = await tx.select({ id: schema.users.id }).from(schema.users).where(verified).limit(1).get();
    if (raced) return false;
    await tx.insert(schema.users).values({
      id,
      hackClubId: `em:${id}`,
      name: email.split("@")[0].slice(0, 80) || "Egg user",
      email,
      emailVerified: true,
      createdAt: now,
    });
    const inviteId = await assertSignupsEnabled({ tx, email, inviteToken, userId: id });
    return { inviteId };
  }));
  if (!created) throw new HttpError(409, LOGIN_ERRORS.email_in_use, "email_in_use");
  await audit(id, "account.register");
  emitSecurityEvent({ type: "account.registered", userId: id });
  if (created.inviteId) {
    await audit(id, "signup_invite.accept", created.inviteId, undefined, { level: "instance" });
  }
  return id;
}

/**
 * Spend a code and return the account it signs in to. A wrong, expired, burned or reused code gives the
 * same error, so nothing about the address is revealed.
 */
export async function signInWithEmailCode(
  rawEmail: string,
  rawCode: string,
  now = Date.now(),
  inviteToken?: string | null,
): Promise<string> {
  const email = normalizeEmail(rawEmail);
  if (!(await spendEmailCode(email, rawCode, now))) {
    throw new HttpError(400, LOGIN_ERRORS.email_code_invalid, "email_code_invalid");
  }
  return emailAccountUserId(email, inviteToken);
}
