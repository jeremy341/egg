import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { SessionUser } from "@/server/auth/session";
import { createSession, upsertUser } from "@/server/auth/session";
import { resetConfigForTests } from "@/server/config";
import { sha256Hex } from "@/server/crypto";
import { schema } from "@/server/db";
import { authed } from "@/server/http";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";
import { POST } from "@/app/api/admin/users/[id]/login-link/route";

vi.mock("@/server/http", async (original) => ({
  ...(await original<typeof import("@/server/http")>()),
  authed: vi.fn(),
}));

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let admin: SessionUser;
let target: SessionUser;

beforeAll(async () => {
  ctx = await useFreshDb();
});

afterAll(async () => {
  await ctx.cleanup();
});

beforeEach(async () => {
  vi.stubEnv("APP_URL", "https://egg.example.test");
  vi.stubEnv("SECURITY_REPORT_ADMIN_ID", "");
  resetConfigForTests();
  rateLimiter().clear();
  await ctx.db.delete(schema.rateLimitHits);
  await ctx.db.delete(schema.loginLinks);
  await ctx.db.delete(schema.auditLog);
  await ctx.db.delete(schema.instanceAdmins);
  await ctx.db.delete(schema.users);
  admin = await upsertUser({ id: "login-link-admin", name: "Admin", email: "admin-login-link@example.test", slackId: null });
  target = await upsertUser({ id: "login-link-target", name: "Target", email: "target-login-link@example.test", slackId: null });
  await ctx.db.insert(schema.instanceAdmins).values({ userId: admin.id, grantedBy: admin.id, grantedAt: new Date() });
  vi.mocked(authed).mockResolvedValue(admin);
  // A freshly signed-in administrator session, which minting a link requires.
  cookie = `__Host-egg_session=${(await createSession(admin.id, null, undefined, { freshAuth: true })).token}`;
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

let cookie = "";
function request(body: unknown) {
  return new NextRequest(`https://egg.example.test/api/admin/users/${target.id}/login-link`, {
    method: "POST",
    headers: { origin: "https://egg.example.test", "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

describe("admin user login-link API", () => {
  it("refuses an authenticated non-administrator", async () => {
    vi.mocked(authed).mockResolvedValue({ id: "ordinary-login-link-user", name: "User", email: null, hackClubId: "user" });

    const response = await POST(request({ minutes: 5 }), { params: Promise.resolve({ id: target.id }) });
    expect(response.status).toBe(403);
  });

  it("returns the one-time URL and records who created it", async () => {
    const response = await POST(request({ minutes: 8 }), { params: Promise.resolve({ id: target.id }) });
    expect(response.status).toBe(201);
    const body = await response.json() as { url: string };
    const url = new URL(body.url);
    const token = url.searchParams.get("token")!;
    expect(url.origin).toBe("https://egg.example.test");
    expect(url.pathname).toBe("/login/link");

    const link = await ctx.db.select().from(schema.loginLinks).where(eq(schema.loginLinks.userId, target.id)).get();
    expect(link?.tokenHash).toBe(sha256Hex(token));
    expect(link?.createdBy).toBe(admin.id);
    expect((await ctx.db.select().from(schema.auditLog)).map((row) => row.action)).toContain("auth.login_link_create");
  });

  it("needs a fresh sign-in", async () => {
    const stale = await createSession(admin.id, null, undefined, { freshAuth: false });
    cookie = `__Host-egg_session=${stale.token}`;
    const response = await POST(request({ minutes: 5 }), { params: Promise.resolve({ id: target.id }) });
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe("reauth_required");
    expect(await ctx.db.select().from(schema.loginLinks)).toHaveLength(0);
  });

  it("will not mint a link for an administrator or for the account named in SECURITY_REPORT_ADMIN_ID", async () => {
    const other = await upsertUser({ id: "login-link-admin-2", name: "Admin Two", email: "admin2-login-link@example.test", slackId: null });
    await ctx.db.insert(schema.instanceAdmins).values({ userId: other.id, grantedBy: admin.id, grantedAt: new Date() });
    expect((await POST(request({}), { params: Promise.resolve({ id: other.id }) })).status).toBe(403);

    vi.stubEnv("SECURITY_REPORT_ADMIN_ID", target.id);
    resetConfigForTests();
    expect((await POST(request({}), { params: Promise.resolve({ id: target.id }) })).status).toBe(403);
    expect(await ctx.db.select().from(schema.loginLinks)).toHaveLength(0);
  });
});
