import { randomInt } from "node:crypto";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import { audit } from "@/server/audit";
import { config } from "@/server/config";
import { keyedDigestHex, safeEqual } from "@/server/crypto";
import { getDb, schema, withLockRetry } from "@/server/db";
import { HttpError } from "@/server/http";
import { mailConfigured, sendMail } from "@/server/mail";
import { enforcePersistentRateLimit, enforceRateLimit, type PersistentRateBucket } from "@/server/rate-limit";
import { getSmtpSettings, sendMail as sendSmtpMail, SmtpSendError } from "@/server/smtp";

/**
 * Proof that a signed-in account controls its email address. A code is mailed to the address and typed
 * back into the same signed-in session. It is a code and not a link on purpose: someone who receives a
 * message they did not ask for cannot verify a stranger's account by opening it.
 */

export const VERIFICATION_TTL_MS = 10 * 60_000;
export const VERIFICATION_MAX_WRONG_GUESSES = 5;
export const VERIFICATION_CODE_FORMAT = /^\d{8}$/;

export type EmailVerificationStatus = { email: string | null; verified: boolean; mailAvailable: boolean };

async function mailAvailable(): Promise<boolean> {
  return mailConfigured() || (await getSmtpSettings()) !== null;
}

async function account(userId: string) {
  const db = await getDb();
  const row = await db
    .select({ email: schema.users.email, verified: schema.users.emailVerified })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .get();
  return { email: row?.email?.trim().toLowerCase() || null, verified: row?.verified === true };
}

export async function emailVerificationStatus(userId: string): Promise<EmailVerificationStatus> {
  return { ...(await account(userId)), mailAvailable: await mailAvailable() };
}

async function limit(bucket: PersistentRateBucket, key: string) {
  enforceRateLimit(bucket, key);
  await enforcePersistentRateLimit(bucket, key);
}

/** The account and the address are part of the input, so a code works for neither another account nor another address. */
function codeDigest(userId: string, email: string, code: string): string {
  return keyedDigestHex("email-verification-code", `${userId}\n${email}\n${code}`);
}

async function deliver(to: string, code: string): Promise<boolean> {
  const subject = "Your Egg email verification code";
  const text =
    `An account on ${config().APP_URL} asked to confirm that this address is its own.\n\n` +
    `The code is ${code}. It works once and expires in 10 minutes.\n\n` +
    "If you did not ask for this, ignore this email and give the code to nobody: whoever enters it is treated as the owner of this address.\n";
  if (mailConfigured()) return sendMail({ to, subject, text });
  const settings = await getSmtpSettings();
  if (!settings) return false;
  try {
    await sendSmtpMail(settings, to, subject, text);
    return true;
  } catch (err) {
    console.warn("verification email failed", err instanceof SmtpSendError ? err.code : "error");
    return false;
  }
}

/** Mail a new code to the account's own address. It replaces any earlier one. */
export async function sendVerificationCode(userId: string, now = Date.now()): Promise<void> {
  const { email, verified } = await account(userId);
  if (!email) throw new HttpError(400, "This account has no email address to verify.", "invalid");
  if (verified) throw new HttpError(409, "This email address is already verified.", "conflict");
  if (!(await mailAvailable())) {
    throw new HttpError(503, "This Egg has no mail set up, so it cannot send a code. Ask whoever runs it to verify your address.", "mail_unavailable");
  }
  // Both keys, and stored apart from the account: deleting an account and making it again does not reset the address.
  await limit("emailVerifySend", `user:${userId}`);
  await limit("emailVerifySend", `email:${email}`);

  const code = randomInt(0, 100_000_000).toString().padStart(8, "0");
  const row = { email, codeHash: codeDigest(userId, email, code), expiresAt: new Date(now + VERIFICATION_TTL_MS), attempts: 0 };
  const db = await getDb();
  await withLockRetry(async () => {
    await db.delete(schema.emailVerificationCodes).where(lt(schema.emailVerificationCodes.expiresAt, new Date(now)));
    await db
      .insert(schema.emailVerificationCodes)
      .values({ userId, ...row })
      .onConflictDoUpdate({ target: schema.emailVerificationCodes.userId, set: row });
  });
  if (!(await deliver(email, code))) {
    throw new HttpError(502, "The email could not be sent. Try again later, or ask whoever runs this Egg.", "mail_failed");
  }
}

const invalidCode = () => new HttpError(400, "That code is wrong or has expired. Ask for a new one.", "code_invalid");

/** Spend the code and mark the address verified. */
export async function confirmVerificationCode(userId: string, rawCode: string, now = Date.now()): Promise<void> {
  await limit("emailVerifyGuess", `user:${userId}`);
  const code = rawCode.replace(/\s+/g, "");
  if (!VERIFICATION_CODE_FORMAT.test(code)) throw invalidCode();
  const { email } = await account(userId);
  const db = await getDb();
  const codes = schema.emailVerificationCodes;
  const row = await db.select().from(codes).where(eq(codes.userId, userId)).get();
  // A code sent to an earlier address proves nothing about the current one.
  if (!row || !email || row.email !== email) throw invalidCode();
  const thisCode = and(eq(codes.userId, userId), eq(codes.codeHash, row.codeHash));

  // Claim a guess before comparing, so parallel guesses cannot all read the same count.
  const claimed = await withLockRetry(() =>
    db
      .update(codes)
      .set({ attempts: sql`${codes.attempts} + 1` })
      .where(and(thisCode, lt(codes.attempts, VERIFICATION_MAX_WRONG_GUESSES), gt(codes.expiresAt, new Date(now))))
      .returning({ attempts: codes.attempts })
  );
  if (claimed.length !== 1) throw invalidCode();
  if (!safeEqual(row.codeHash, codeDigest(userId, email, code))) {
    if (claimed[0].attempts >= VERIFICATION_MAX_WRONG_GUESSES) await withLockRetry(() => db.delete(codes).where(thisCode));
    throw invalidCode();
  }

  await withLockRetry(() =>
    db.transaction(async (tx) => {
      const spent = await tx.delete(codes).where(thisCode).returning({ userId: codes.userId });
      if (spent.length !== 1) throw invalidCode();
      // One address is verified for one account. Said only now, to someone who has shown they read the mailbox.
      const other = await tx
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(sql`lower(${schema.users.email}) = ${email} AND ${schema.users.emailVerified} = 1 AND ${schema.users.id} <> ${userId}`)
        .limit(1)
        .get();
      if (other) {
        throw new HttpError(409, "Another account here already uses this address as verified. Sign in to that account instead.", "email_in_use");
      }
      const updated = await tx
        .update(schema.users)
        .set({ emailVerified: true, emailProven: email })
        .where(sql`${schema.users.id} = ${userId} AND lower(trim(${schema.users.email})) = ${email}`)
        .returning({ id: schema.users.id });
      if (updated.length !== 1) throw invalidCode();
    })
  );
  await audit(userId, "account.email_verify");
}
