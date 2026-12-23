import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";
import { upsertUser } from "@/server/auth/session";
import { resetConfigForTests } from "@/server/config";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";
import { createLoginLink } from "@/server/login-links";
import LoginLinkPage from "@/app/(auth)/login/link/page";
import { GET, POST } from "@/app/api/auth/login-link/route";

vi.mock("@/lib/fonts", () => ({ pixel: { variable: "--font-pixel" } }));

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let sequence = 0;

beforeAll(async () => {
  ctx = await useFreshDb();
});

afterAll(async () => {
  await ctx.cleanup();
});

beforeEach(async () => {
  vi.stubEnv("APP_URL", "https://egg.example.test");
  resetConfigForTests();
  await ctx.db.delete(schema.loginLinks);
  await ctx.db.delete(schema.auditLog);
  await ctx.db.delete(schema.sessions);
  await ctx.db.delete(schema.instanceAdmins);
  await ctx.db.delete(schema.users);
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

async function user(name = "Login Link User") {
  sequence += 1;
  return upsertUser({
    id: `hc:login-link-route-${sequence}`,
    name,
    email: `login-link-route-${sequence}@example.test`,
    slackId: null,
  });
}

function request(path: string, method: string) {
  return new NextRequest(`https://egg.example.test${path}`, {
    method,
    headers: { origin: "https://egg.example.test", "user-agent": "login-link-test" },
  });
}

describe("one-time login-link route", () => {
  it("GET redirects to a confirmation page, whose POST form does not redeem by itself", async () => {
    const account = await user();
    const token = await createLoginLink(account.id, { createdBy: account.id });

    const response = await GET(request(`/api/auth/login-link?token=${token}`, "GET"), undefined);
    expect(response.status).toBe(303);
    const destination = new URL(response.headers.get("location")!);
    expect(destination.pathname).toBe("/login/link");
    expect(destination.searchParams.get("token")).toBe(token);

    const page = await LoginLinkPage({ searchParams: Promise.resolve({ token, next: "/account" }) });
    const html = renderToStaticMarkup(page);
    expect(html).toContain('method="post"');
    expect(html).toContain("Sign in");
    expect((await ctx.db.select().from(schema.loginLinks).where(eq(schema.loginLinks.userId, account.id)).get())?.usedAt).toBeNull();
  });

  it("spends the token once and starts a session", async () => {
    const account = await user();
    const token = await createLoginLink(account.id, { createdBy: account.id });

    const response = await POST(request(`/api/auth/login-link?token=${token}&next=%2Faccount`, "POST"), undefined);
    expect(response.status).toBe(303);
    expect(new URL(response.headers.get("location")!).pathname).toBe("/account");
    expect(response.headers.get("set-cookie")).toContain("egg_session=");
    const session = await ctx.db.select().from(schema.sessions).where(eq(schema.sessions.userId, account.id)).get();
    // An administrator-made link signs the person in but is not a fresh sign-in.
    expect(session?.freshAuthAt ?? null).toBeNull();
    expect((await ctx.db.select().from(schema.auditLog)).map((row) => row.action)).toContain("auth.login_link_use");
  });

  it("starts a fresh session only for a link minted on the host", async () => {
    const account = await user();
    const token = await createLoginLink(account.id, { createdBy: "host-cli" });
    const response = await POST(request(`/api/auth/login-link?token=${token}`, "POST"), undefined);
    expect(response.status).toBe(303);
    const session = await ctx.db.select().from(schema.sessions).where(eq(schema.sessions.userId, account.id)).get();
    expect(session?.freshAuthAt).toBeInstanceOf(Date);
  });

  it("gives banned and invalid tokens the same generic failure", async () => {
    const suspended = await user("Suspended User");
    await ctx.db.update(schema.users).set({ status: "suspended", suspendedAt: new Date(0), graceEndsAt: new Date(0) }).where(eq(schema.users.id, suspended.id));
    const bannedToken = await createLoginLink(suspended.id, { createdBy: suspended.id });

    const invalid = await POST(request("/api/auth/login-link?token=never-issued", "POST"), undefined);
    const banned = await POST(request(`/api/auth/login-link?token=${bannedToken}`, "POST"), undefined);
    expect(banned.status).toBe(invalid.status);
    expect(banned.headers.get("location")).toBe(invalid.headers.get("location"));
    expect(new URL(banned.headers.get("location")!).searchParams.get("error")).toBe("login_link_invalid");
    expect(await ctx.db.select().from(schema.sessions).where(eq(schema.sessions.userId, suspended.id)).get()).toBeUndefined();
  });
});
