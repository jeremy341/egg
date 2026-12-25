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

/** Codes are single-use, short-lived, and stored as address-bound keyed digests; other account types never merge by email. */

export const EMAIL_CODE_TTL_MS = 10 * 60_000;
export const EMAIL_CODE_MAX_WRONG_GUESSES = 5;
/** The database limit survives restarts; five guesses per code caps online guessing at 25 tries per address per hour. */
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

/** Requires the feature flag and an email webhook or instance SMTP transport. */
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

/** Replaces older codes and sends a new one; the caller responds identically for known and unknown addresses. */
export async function issueEmailCode(rawEmail: string, now = Date.now()): Promise<void> {
  const email = normalizeEmail(rawEmail);
  if (!EMAIL_RE.test(email)) return;
  const code = generateEmailCode();
  const db = await getDb();
  const issued = await withLockRetry(() =>
    db.transaction(async (tx) => {
      // Counted inside the write transaction, so parallel requests cannot all pass the cap.
      const recent = await tx
        .select({ n: count() })
        .from(schema.emailLoginCodes)
        .where(and(eq(schema.emailLoginCodes.email, email), gt(schema.emailLoginCodes.createdAt, new Date(now - HOUR_MS))))
        .get();
      if ((recent?.n ?? 0) >= EMAIL_CODE_MAX_PER_HOUR) return false;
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
      return true;
    })
  );
  // Over the hourly cap: send nothing, and the caller still answers exactly as for any other request.
  if (issued) await deliverCode(email, code);
}

/** Every failure returns false to avoid revealing address state; the fifth wrong guess burns the code. */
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

/** Creates an `em:` account only when signup is allowed; addresses owned by other account types are never merged. */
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

/** Spends a code and returns its account; every invalid code produces the same error. */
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
