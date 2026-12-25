import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { config, resetConfigForTests } from "@/server/config";
import { SECURITY_EVENT_TYPES } from "@/server/security-events";
import { isFreshAuth, SESSION_COOKIE, upsertUser, userForSessionToken } from "@/server/auth/session";
import { setMailSenderForTests, type MailMessage } from "@/server/mail";
import { rateLimiter } from "@/server/rate-limit";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";
import { createSignupInvite } from "@/server/signup-invites";
import { instanceUnclaimed } from "@/server/instance-flags";
import { POST as requestCode } from "@/app/api/auth/email-code/request/route";
import { POST as verifyCode } from "@/app/api/auth/email-code/verify/route";

vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  connection: async () => undefined,
}));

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
  await ctx.db.delete(schema.rateLimitHits);
  sent = [];
  setMailSenderForTests(async (message) => {
    sent.push(message);
  });
  await ctx.db.delete(schema.signupInvites);
  await ctx.db.delete(schema.emailLoginCodes);
  await ctx.db.delete(schema.sessions);
  await ctx.db.delete(schema.users);
});
afterEach(() => {
  setMailSenderForTests(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetConfigForTests();
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(`http://localhost:3000${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

const requestFor = (email: string, headers?: Record<string, string>) =>
  requestCode(post("/api/auth/email-code/request", { email }, headers), undefined);
const verifyFor = (email: string, code: string, extra: Record<string, unknown> = {}, inviteToken?: string) =>
  verifyCode(post("/api/auth/email-code/verify", { email, code, ...extra }, inviteToken ? { cookie: `egg_invite=${inviteToken}` } : {}), undefined);

async function claimedAdmin() {
  const admin = await upsertUser({ id: "email-code-admin", name: "Admin", email: "admin@example.com", slackId: null });
  vi.stubEnv("SECURITY_REPORT_ADMIN_ID", admin.id);
  vi.stubEnv("SIGNUP_MODE", "invite_only");
  resetConfigForTests();
  return admin;
}

function codeFromMail(): string {
  const match = sent.at(-1)?.text.match(/sign-in code is (\d{6})\./);
  if (!match) throw new Error("no code in the last message");
  return match[1];
}
const wrongCode = (code: string) => (code === "000000" ? "111111" : "000000");
const errorCode = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

describe("requesting a code", () => {
  it("answers the same way for an address with an account and one without", async () => {
    await ctx.db.insert(schema.users).values({
      id: "u-known",
      hackClubId: "em:u-known",
      name: "Known",
      email: "known@example.com",
      emailVerified: true,
      createdAt: new Date(),
    });
    const known = await requestFor("known@example.com");
    const unknown = await requestFor("nobody@example.com");
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(await known.text()).toBe(await unknown.text());
    // Both addresses get a code, so the mail does not reveal which one has an account.
    expect(sent.map((m) => m.to).sort()).toEqual(["known@example.com", "nobody@example.com"]);
  });

  it("answers the same way for a malformed address, and sends nothing", async () => {
    const res = await requestFor("not-an-address");
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(0);
  });

  it("is refused with 404 when the flag is off", async () => {
    vi.stubEnv("EMAIL_CODE_SIGNIN", "0");
    resetConfigForTests();
    const res = await requestFor("sam@example.com");
    expect(res.status).toBe(404);
    expect(sent).toHaveLength(0);
  });

  it("is refused with 503 when the flag is on but no mail transport exists", async () => {
    setMailSenderForTests(null);
    const res = await requestFor("sam@example.com");
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe("email_code_unavailable");
  });

  it("is rate limited per address", async () => {
    for (let i = 0; i < 20; i++) expect((await requestFor("busy@example.com")).status).toBe(200);
    const res = await requestFor("busy@example.com");
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    expect(await errorCode(res)).toBe("rate_limited");
  }, 60_000);
});

describe("verifying a code", () => {
  it("emits listed registration and sign-in events after consuming a valid code", async () => {
    await requestFor("events@example.com");
    vi.stubEnv("SECURITY_EVENT_WEBHOOK_URL", "https://events.example.test/hook");
    resetConfigForTests();
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      void url;
      void init;
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await verifyFor("events@example.com", codeFromMail());

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const payloads = fetchMock.mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
    expect(payloads.map((payload) => payload.type)).toEqual(["account.registered", "signin.succeeded"]);
    for (const payload of payloads) expect(SECURITY_EVENT_TYPES).toContain(payload.type);
    expect(payloads[0].userId).toBeTruthy();
    expect(payloads[1].userId).toBe(payloads[0].userId);
  }, 60_000);

  it("emits an anonymous failed-sign-in event for an invalid code", async () => {
    await requestFor("events@example.com");
    vi.stubEnv("SECURITY_EVENT_WEBHOOK_URL", "https://events.example.test/hook");
    resetConfigForTests();
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      void url;
      void init;
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await verifyFor("events@example.com", wrongCode(codeFromMail()));

    expect(fetchMock).toHaveBeenCalledOnce();
    const payload = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(payload.type).toBe("signin.failed");
    expect(SECURITY_EVENT_TYPES).toContain(payload.type);
    expect(payload).not.toHaveProperty("userId");
    expect(JSON.stringify(payload)).not.toContain("events@example.com");
  }, 60_000);

  it("creates an email account and a fresh session that the browser keeps", async () => {
    await requestFor("sam@example.com");
    const res = await verifyFor("Sam@Example.com", codeFromMail(), { next: "/projects/1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signedIn: true, next: "/projects/1" });

    const cookie = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`)) ?? "";
    expect(cookie).not.toBe("");
    const token = decodeURIComponent(cookie.split(";")[0].split("=").slice(1).join("="));
    const user = await userForSessionToken(token);
    expect(user?.hackClubId.startsWith("em:")).toBe(true);
    expect(user?.email).toBe("sam@example.com");
    expect(await isFreshAuth(token, Date.now(), user?.id)).toBe(true);
  }, 60_000);

  it("refuses an open redirect in next and goes to the dashboard instead", async () => {
    await requestFor("sam@example.com");
    const res = await verifyFor("sam@example.com", codeFromMail(), { next: "https://evil.example/" });
    expect((await res.json()).next).toBe("/projects");
  });

  it("refuses a wrong code with email_code_invalid and no session", async () => {
    await requestFor("sam@example.com");
    const res = await verifyFor("sam@example.com", wrongCode(codeFromMail()));
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("email_code_invalid");
    expect(res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBeUndefined();
    expect(await ctx.db.select().from(schema.sessions)).toHaveLength(0);
  });

  it("refuses a code that was already used", async () => {
    await requestFor("sam@example.com");
    const code = codeFromMail();
    expect((await verifyFor("sam@example.com", code)).status).toBe(200);
    const again = await verifyFor("sam@example.com", code);
    expect(await errorCode(again)).toBe("email_code_invalid");
  });

  it("refuses a new account with signups closed, using the same message", async () => {
    await upsertUser({ id: "ident!admin", name: "Admin", email: "admin@example.com", slackId: null });
    vi.stubEnv("SECURITY_REPORT_ADMIN_ID", "ident!admin");
    vi.stubEnv("SIGNUP_MODE", "closed");
    resetConfigForTests();
    await requestFor("new@example.com");
    const res = await verifyFor("new@example.com", codeFromMail());
    expect(res.status).toBe(403);
    expect(res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBeUndefined();
  }, 60_000);

  it("requires an invite to create an email-code account in invite-only mode", async () => {
    await claimedAdmin();
    expect(config().SIGNUP_MODE).toBe("invite_only");
    expect(await instanceUnclaimed()).toBe(false);
    await requestFor("new@example.com");
    const response = await verifyFor("new@example.com", codeFromMail());

    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("signup_invite_invalid");
    expect(await ctx.db.select().from(schema.users)).toHaveLength(1);
  });

  it("consumes an invite that matches the verified email-code address", async () => {
    const admin = await claimedAdmin();
    const invite = await createSignupInvite(admin.id, { email: "new@example.com" });
    const token = new URL(invite.url).searchParams.get("invite")!;
    await requestFor("new@example.com");
    const response = await verifyFor("new@example.com", codeFromMail(), {}, token);

    expect(response.status).toBe(200);
    expect((await response.json()).signedIn).toBe(true);
    const [row] = await ctx.db.select().from(schema.signupInvites);
    expect(row.usedAt).toBeInstanceOf(Date);
    expect(row.usedBy).toBeTruthy();
  });

  it("lets an existing email-code account sign in without an invite", async () => {
    vi.stubEnv("SECURITY_REPORT_ADMIN_ID", "email-code-claimed");
    vi.stubEnv("SIGNUP_MODE", "invite_only");
    resetConfigForTests();
    await ctx.db.insert(schema.users).values({
      id: "em-existing",
      hackClubId: "em:em-existing",
      name: "Existing",
      email: "existing@example.com",
      emailVerified: true,
      createdAt: new Date(),
    });
    await requestFor("existing@example.com");
    const response = await verifyFor("existing@example.com", codeFromMail());

    expect(response.status).toBe(200);
    expect((await response.json()).signedIn).toBe(true);
  });

  it("is refused with 404 when the flag is off", async () => {
    vi.stubEnv("EMAIL_CODE_SIGNIN", "0");
    resetConfigForTests();
    const res = await verifyFor("sam@example.com", "123456");
    expect(res.status).toBe(404);
  });
});
