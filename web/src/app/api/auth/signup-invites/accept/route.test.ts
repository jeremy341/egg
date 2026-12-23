import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { resetConfigForTests } from "@/server/config";
import { schema } from "@/server/db";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";
import { createSignupInvite } from "@/server/signup-invites";
import { GET } from "@/app/api/auth/signup-invites/accept/route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let inviteUrl: string;

beforeAll(async () => {
  ctx = await useFreshDb();
});

afterAll(async () => {
  await ctx.cleanup();
});

beforeEach(async () => {
  vi.stubEnv("APP_URL", "https://egg.example.com");
  vi.stubEnv("SECURITY_REPORT_ADMIN_ID", "");
  resetConfigForTests();
  rateLimiter().clear();
  await ctx.db.delete(schema.rateLimitHits);
  await ctx.db.delete(schema.signupInvites);
  await ctx.db.delete(schema.auditLog);
  await ctx.db.delete(schema.instanceAdmins);
  await ctx.db.delete(schema.users);
  const admin = await (await import("@/server/auth/session")).upsertUser({
    id: "signup-cookie-admin", name: "Admin", email: "admin@example.com", slackId: null,
  });
  await ctx.db.insert(schema.instanceAdmins).values({ userId: admin.id, grantedBy: admin.id, grantedAt: new Date() });
  const issued = await createSignupInvite(admin.id, { email: "new@example.com" });
  inviteUrl = issued.url;
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

it("sets a short-lived HttpOnly invite cookie and redirects to a clean login URL", async () => {
  const token = new URL(inviteUrl).searchParams.get("invite")!;
  const response = await GET(new NextRequest(`https://egg.example.com/api/auth/signup-invites/accept?token=${token}`), undefined);
  const cookie = response.headers.getSetCookie().find((header) => header.startsWith("egg_invite=")) ?? "";

  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("https://egg.example.com/login");
  expect(cookie).toContain(`egg_invite=${token}`);
  expect(cookie).toMatch(/HttpOnly/i);
  expect(cookie).toMatch(/Secure/i);
  expect(cookie).toMatch(/SameSite=Lax/i);
  expect(cookie).toMatch(/Max-Age=900/i);
  expect(response.headers.get("cache-control")).toContain("no-store");
});

it("uses the generic invite error and does not set a cookie for an invalid token", async () => {
  const response = await GET(new NextRequest("https://egg.example.com/api/auth/signup-invites/accept?token=wrong"), undefined);

  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toContain("error=signup_invite_invalid");
  expect(response.headers.getSetCookie().some((header) => header.startsWith("egg_invite="))).toBe(false);
});

it("rate-limits invite token checks with the signIn bucket", async () => {
  const token = new URL(inviteUrl).searchParams.get("invite")!;
  let response: Response | undefined;
  for (let i = 0; i < 21; i++) {
    response = await GET(new NextRequest(`https://egg.example.com/api/auth/signup-invites/accept?token=${token}`), undefined);
  }

  expect(response?.status).toBe(429);
});
