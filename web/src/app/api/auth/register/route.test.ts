import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { resetConfigForTests } from "@/server/config";
import { SESSION_COOKIE, upsertUser, userForSessionToken } from "@/server/auth/session";
import { verifyLocalPassword } from "@/server/auth/local-password";
import { normalizeRecoveryKey } from "@/server/auth/password-signin";
import { rateLimiter } from "@/server/rate-limit";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";
import { POST } from "@/app/api/auth/register/route";

vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  connection: async () => undefined,
}));

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
beforeAll(async () => {
  ctx = await useFreshDb();
});
afterAll(async () => {
  await ctx.cleanup();
});

const PASSWORD = "a long enough password";
const EMAIL = "sam@example.com";

beforeEach(async () => {
  vi.stubEnv("APP_URL", "http://localhost:3000");
  vi.stubEnv("PASSWORD_ACCOUNTS", "1");
  vi.stubEnv("SIGNUP_MODE", "");
  vi.stubEnv("SECURITY_REPORT_ADMIN_ID", "");
  resetConfigForTests();
  rateLimiter().clear();
  await ctx.db.delete(schema.auditLog);
  await ctx.db.delete(schema.sessions);
  await ctx.db.delete(schema.localAuthCredentials);
  await ctx.db.delete(schema.instanceAdmins);
  await ctx.db.delete(schema.users);
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

const register = (fields: Record<string, string>) =>
  POST(
    new NextRequest("http://localhost:3000/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    }),
    undefined
  );

const good = (over: Record<string, string> = {}) => ({
  email: "Sam@Example.com",
  name: "Sam",
  password: PASSWORD,
  confirmPassword: PASSWORD,
  ...over,
});

const errorOf = (res: Response) => new URL(res.headers.get("location") ?? "", "http://localhost").searchParams.get("error");
const users = () => ctx.db.select().from(schema.users).all();

describe("register with an email and a password", () => {
  it("is refused with registration_off when PASSWORD_ACCOUNTS is off", async () => {
    vi.stubEnv("PASSWORD_ACCOUNTS", "0");
    resetConfigForTests();
    const res = await register(good());
    expect(res.status).toBe(303);
    expect(errorOf(res)).toBe("registration_off");
    expect(await users()).toHaveLength(0);
  });

  it("refuses a short password with password_weak", async () => {
    const res = await register(good({ password: "short", confirmPassword: "short" }));
    expect(errorOf(res)).toBe("password_weak");
    expect(await users()).toHaveLength(0);
  });

  it("refuses mismatched passwords with password_mismatch", async () => {
    const res = await register(good({ confirmPassword: "a different long password" }));
    expect(errorOf(res)).toBe("password_mismatch");
    expect(await users()).toHaveLength(0);
  });

  it("refuses an email already in use, whatever its case, with email_taken", async () => {
    await upsertUser({ id: "ident!old", name: "Old", email: "sam@example.com", slackId: null });
    const res = await register(good({ email: "SAM@Example.COM" }));
    expect(errorOf(res)).toBe("email_taken");
    expect(res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBeUndefined();
    expect(await users()).toHaveLength(1);
  });

  it("creates a password account, a credential with a recovery key hash, and signs in", async () => {
    const res = await register(good());
    expect(res.status).toBe(200);

    const html = await res.text();
    const match = html.match(/<code>([A-Z2-7]{4}(?:-[A-Z2-7]{4}){7})<\/code>/);
    expect(match).not.toBeNull();
    const recoveryKey = match![1];

    const [user] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, EMAIL));
    expect(user).toBeDefined();
    // The account carries the `pw:` marker that the sign-in lockout rule reads (hackClubId).
    expect(user.hackClubId.startsWith("pw:")).toBe(true);
    expect(user.name).toBe("Sam");

    const [credential] = await ctx.db.select().from(schema.localAuthCredentials);
    expect(credential.userId).toBe(user.id);
    expect(credential.recoveryKeyHash).toBeTruthy();
    expect(await verifyLocalPassword(PASSWORD, credential.passwordHash)).toBe(true);
    expect(await verifyLocalPassword(normalizeRecoveryKey(recoveryKey), credential.recoveryKeyHash!)).toBe(true);
    // The key is shown once and never stored in the clear.
    expect(JSON.stringify(credential)).not.toContain(recoveryKey);

    const cookie = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`)) ?? "";
    expect(cookie).not.toBe("");
    const token = decodeURIComponent(cookie.split(";")[0].split("=").slice(1).join("="));
    expect((await userForSessionToken(token))?.id).toBe(user.id);
  });

  it("refuses with signups_closed when SIGNUP_MODE is closed on a claimed instance", async () => {
    await upsertUser({ id: "ident!admin", name: "Admin", email: "admin@example.com", slackId: null });
    vi.stubEnv("SECURITY_REPORT_ADMIN_ID", "ident!admin");
    vi.stubEnv("SIGNUP_MODE", "closed");
    resetConfigForTests();
    const res = await register(good());
    expect(errorOf(res)).toBe("signups_closed");
    expect(await users()).toHaveLength(1);
    expect(await ctx.db.select().from(schema.localAuthCredentials)).toHaveLength(0);
  });

  it("still creates the first account on an unclaimed instance when SIGNUP_MODE is closed", async () => {
    vi.stubEnv("SIGNUP_MODE", "closed");
    resetConfigForTests();
    const res = await register(good());
    expect(res.status).toBe(200);
    expect(await users()).toHaveLength(1);
  });
});
