import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { resetConfigForTests } from "@/server/config";
import { EMAIL_CODE_MAX_PER_HOUR, EMAIL_CODE_TTL_MS, issueEmailCode, signInWithEmailCode, spendEmailCode } from "@/server/auth/email-code";
import { hasOtherSignIn, signInEnvironment, type SignInEnvironment } from "@/server/auth/password-signin";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { HttpError } from "@/server/http";
import { setMailSenderForTests, type MailMessage } from "@/server/mail";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let sent: MailMessage[];

beforeAll(async () => {
  ctx = await useFreshDb();
});
afterAll(async () => {
  setMailSenderForTests(null);
  await ctx.cleanup();
});

beforeEach(async () => {
  vi.stubEnv("APP_URL", "http://localhost:3000");
  vi.stubEnv("EMAIL_CODE_SIGNIN", "1");
  vi.stubEnv("SIGNUP_MODE", "");
  vi.stubEnv("SECURITY_REPORT_ADMIN_ID", "");
  resetConfigForTests();
  rateLimiter().clear();
  sent = [];
  setMailSenderForTests(async (message) => {
    sent.push(message);
  });
  await ctx.db.delete(schema.emailLoginCodes);
  await ctx.db.delete(schema.sessions);
  await ctx.db.delete(schema.instanceAdmins);
  await ctx.db.delete(schema.users);
});
afterEach(() => {
  setMailSenderForTests(null);
  vi.unstubAllEnvs();
  resetConfigForTests();
});

const EMAIL = "sam@example.com";
const users = () => ctx.db.select().from(schema.users).all();

/** The code is only ever in the mail, so the tests read it from there. */
function codeFromMail(): string {
  const last = sent.at(-1);
  const match = last?.text.match(/sign-in code is (\d{6})\./);
  if (!match) throw new Error("no code in the last message");
  return match[1];
}
const wrongCode = (code: string) => (code === "000000" ? "111111" : "000000");

describe("issuing a code", () => {
  it("sends one six-digit code to the address and stores only a digest of it", async () => {
    await issueEmailCode("  Sam@Example.COM ");
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(EMAIL);
    const code = codeFromMail();
    const [row] = await ctx.db.select().from(schema.emailLoginCodes);
    expect(row.email).toBe(EMAIL);
    expect(row.codeHash).not.toContain(code);
    expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.attempts).toBe(0);
    expect(row.usedAt).toBeNull();
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(EMAIL_CODE_TTL_MS);
  });

  it("retires the older code for the same address when a new one is issued", async () => {
    const now = Date.now();
    await issueEmailCode(EMAIL, now);
    const first = codeFromMail();
    await issueEmailCode(EMAIL, now + 1000);
    const second = codeFromMail();
    expect(await spendEmailCode(EMAIL, first, now + 2000)).toBe(false);
    expect(await spendEmailCode(EMAIL, second, now + 2000)).toBe(true);
  });

  it("sends nothing for a string that is not an address", async () => {
    await issueEmailCode("not an address");
    expect(sent).toHaveLength(0);
    expect(await ctx.db.select().from(schema.emailLoginCodes)).toHaveLength(0);
  });
});

describe("guess limits", () => {
  it("lets at most five of many parallel guesses be compared, and never lets the code in after that", async () => {
    await issueEmailCode(EMAIL);
    const code = codeFromMail();
    const bad = wrongCode(code);
    const results = await Promise.all(Array.from({ length: 20 }, () => spendEmailCode(EMAIL, bad)));
    expect(results.every((r) => r === false)).toBe(true);
    const [row] = await ctx.db.select().from(schema.emailLoginCodes);
    expect(row.attempts).toBe(5);
    expect(row.usedAt).not.toBeNull();
    expect(await spendEmailCode(EMAIL, code)).toBe(false);
  }, 60_000);

  it("issues at most five codes an hour for one address, answering the same way", async () => {
    for (let i = 0; i < 8; i++) await issueEmailCode(EMAIL);
    expect(sent).toHaveLength(5);
    expect(await ctx.db.select().from(schema.emailLoginCodes)).toHaveLength(5);
    // An hour later it works again.
    await issueEmailCode(EMAIL, Date.now() + 61 * 60_000);
    expect(sent).toHaveLength(6);
  }, 60_000);
});

describe("checking a code", () => {
  it("counts a wrong guess, and burns the code on the fifth", async () => {
    await issueEmailCode(EMAIL);
    const code = codeFromMail();
    const bad = wrongCode(code);
    for (let i = 1; i <= 4; i++) {
      expect(await spendEmailCode(EMAIL, bad)).toBe(false);
      const [row] = await ctx.db.select().from(schema.emailLoginCodes);
      expect(row.attempts).toBe(i);
      expect(row.usedAt).toBeNull();
    }
    expect(await spendEmailCode(EMAIL, bad)).toBe(false);
    const [burned] = await ctx.db.select().from(schema.emailLoginCodes);
    expect(burned.attempts).toBe(5);
    expect(burned.usedAt).not.toBeNull();
    // Even the right code no longer works once burned.
    expect(await spendEmailCode(EMAIL, code)).toBe(false);
  }, 60_000);

  it("accepts the right code as the fifth guess, and refuses it again afterwards", async () => {
    await issueEmailCode(EMAIL);
    const code = codeFromMail();
    for (let i = 0; i < 4; i++) expect(await spendEmailCode(EMAIL, wrongCode(code))).toBe(false);
    expect(await spendEmailCode(EMAIL, code)).toBe(true);
    expect(await spendEmailCode(EMAIL, code)).toBe(false);
  }, 60_000);

  it("refuses an expired code, even when it is right", async () => {
    const issued = Date.now();
    await issueEmailCode(EMAIL, issued);
    const code = codeFromMail();
    expect(await spendEmailCode(EMAIL, code, issued + EMAIL_CODE_TTL_MS + 1)).toBe(false);
    const [row] = await ctx.db.select().from(schema.emailLoginCodes);
    expect(row.usedAt).toBeNull();
  });

  it("refuses a code that was typed with the wrong address", async () => {
    await issueEmailCode(EMAIL);
    const code = codeFromMail();
    expect(await spendEmailCode("other@example.com", code)).toBe(false);
  });

  it("refuses anything that is not six digits without counting it", async () => {
    await issueEmailCode(EMAIL);
    expect(await spendEmailCode(EMAIL, "12345")).toBe(false);
    expect(await spendEmailCode(EMAIL, "abcdef")).toBe(false);
    const [row] = await ctx.db.select().from(schema.emailLoginCodes);
    expect(row.attempts).toBe(0);
  });

  it("accepts a code typed with spaces in it", async () => {
    await issueEmailCode(EMAIL);
    const code = codeFromMail();
    expect(await spendEmailCode(EMAIL, `${code.slice(0, 3)} ${code.slice(3)}`)).toBe(true);
  });
});

describe("signing in with a code", () => {
  it("creates an email account on first use when signups are open, and signs the same account in again", async () => {
    await issueEmailCode(EMAIL);
    const id = await signInWithEmailCode(EMAIL, codeFromMail());
    const [user] = await ctx.db.select().from(schema.users).where(eq(schema.users.id, id));
    expect(user.hackClubId).toBe(`em:${id}`);
    expect(user.email).toBe(EMAIL);
    expect(user.emailVerified).toBe(true);

    await issueEmailCode(EMAIL);
    expect(await signInWithEmailCode(EMAIL, codeFromMail())).toBe(id);
    expect(await users()).toHaveLength(1);
  });

  it("refuses a new account while signups are closed, but still signs in an existing one", async () => {
    await issueEmailCode(EMAIL);
    const first = await signInWithEmailCode(EMAIL, codeFromMail());
    // An instance with an administrator is claimed; an unclaimed one always lets its first account in.
    await upsertUser({ id: "ident!admin", name: "Admin", email: "admin@example.com", slackId: null });
    vi.stubEnv("SECURITY_REPORT_ADMIN_ID", "ident!admin");
    vi.stubEnv("SIGNUP_MODE", "closed");
    resetConfigForTests();

    await issueEmailCode("new@example.com");
    await expect(signInWithEmailCode("new@example.com", codeFromMail())).rejects.toMatchObject({ status: 403 });
    expect(await users()).toHaveLength(2);

    await issueEmailCode(EMAIL);
    expect(await signInWithEmailCode(EMAIL, codeFromMail())).toBe(first);
  }, 60_000);

  it("refuses an address that belongs to a Hack Club account, and does not merge the two", async () => {
    const hc = await upsertUser({ id: "ident!hc", name: "Hack Club", email: EMAIL, slackId: null, emailVerified: true });
    await issueEmailCode(EMAIL);
    const error = await signInWithEmailCode(EMAIL, codeFromMail()).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).code).toBe("email_in_use");
    const all = await users();
    expect(all).toHaveLength(1);
    expect(all[0].id).toBe(hc.id);
    expect(all[0].hackClubId).toBe("ident!hc");
  });

  it("is not locked out by an account that only claims the address without verifying it", async () => {
    const squatter = await upsertUser({ id: "pw!squat", name: "Squatter", email: EMAIL, slackId: null, emailVerified: false });
    await issueEmailCode(EMAIL);
    const id = await signInWithEmailCode(EMAIL, codeFromMail());
    expect(id).not.toBe(squatter.id);
    const mine = (await users()).find((u) => u.id === id);
    expect(mine?.hackClubId).toBe(`em:${id}`);
    expect(mine?.emailVerified).toBe(true);
  }, 60_000);

  it("refuses a wrong code with the same error as an expired one", async () => {
    await issueEmailCode(EMAIL);
    const code = codeFromMail();
    const error = await signInWithEmailCode(EMAIL, wrongCode(code)).catch((err: unknown) => err);
    expect(error).toMatchObject({ status: 400, code: "email_code_invalid" });
    expect(await users()).toHaveLength(0);
  });
});

describe("lockout rule for email accounts", () => {
  const on: SignInEnvironment = {
    hackClubConfigured: false,
    oidcConfigured: false,
    devLogin: false,
    production: false,
    localMode: false,
    emailCode: true,
  };

  it("lets an email-code account turn its password off only while email sign-in is on with a transport", () => {
    expect(hasOtherSignIn({ hackClubId: "em:0b8f6c1e-1111-4222-8333-444455556666" }, on)).toBe(true);
    expect(hasOtherSignIn({ hackClubId: "em:0b8f6c1e-1111-4222-8333-444455556666" }, { ...on, emailCode: false })).toBe(false);
    expect(hasOtherSignIn({ hackClubId: "em:0b8f6c1e-1111-4222-8333-444455556666" }, { ...on, emailCode: undefined })).toBe(false);
  });

  it("does not count Hack Club sign-in as the other way for an email-code account", () => {
    expect(
      hasOtherSignIn({ hackClubId: "em:0b8f6c1e-1111-4222-8333-444455556666" }, { ...on, emailCode: false, hackClubConfigured: true })
    ).toBe(false);
  });

  it("reads the environment transport when it builds the sign-in environment", () => {
    // The test override counts as a transport, so the flag alone decides here.
    expect(signInEnvironment().emailCode).toBe(true);
    setMailSenderForTests(null);
    expect(signInEnvironment().emailCode).toBe(false);
  });
});

describe("the hourly cap under parallel requests", () => {
  it("creates and mails no more than the cap", async () => {
    await Promise.all(Array.from({ length: 20 }, () => issueEmailCode(EMAIL)));
    expect(await ctx.db.select().from(schema.emailLoginCodes).all()).toHaveLength(EMAIL_CODE_MAX_PER_HOUR);
    expect(sent).toHaveLength(EMAIL_CODE_MAX_PER_HOUR);
  });
});
