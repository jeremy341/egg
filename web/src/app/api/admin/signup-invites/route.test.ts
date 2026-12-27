import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { resetConfigForTests } from "@/server/config";
import type { SessionUser } from "@/server/auth/session";
import { createSession, upsertUser } from "@/server/auth/session";
import { rateLimiter } from "@/server/rate-limit";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";

vi.mock("@/server/http", async (original) => ({
  ...(await original<typeof import("@/server/http")>()),
  authed: vi.fn(),
}));

import { authed } from "@/server/http";
import { GET, POST } from "@/app/api/admin/signup-invites/route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let admin: SessionUser;
let session: string;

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
  await ctx.db.delete(schema.signupInvites);
  await ctx.db.delete(schema.auditLog);
  await ctx.db.delete(schema.instanceAdmins);
  await ctx.db.delete(schema.users);
  admin = await upsertUser({ id: "signup-invite-admin", name: "Admin", email: "admin@example.com", slackId: null });
  await ctx.db.insert(schema.instanceAdmins).values({ userId: admin.id, grantedBy: admin.id, grantedAt: new Date() });
  vi.mocked(authed).mockResolvedValue(admin);
  session = (await createSession(admin.id, null, undefined, { freshAuth: true })).token;
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

function request(path: string, method: string, body?: unknown) {
  return new NextRequest(`https://egg.example.com${path}`, {
    method,
    headers: {
      origin: "https://egg.example.com", cookie: `__Host-egg_session=${session}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("admin signup invite collection API", () => {
  it("refuses authenticated non-administrators", async () => {
    vi.mocked(authed).mockResolvedValue({ id: "ordinary-user", name: "User", email: null, hackClubId: "user" });
    const response = await GET(request("/api/admin/signup-invites", "GET"), undefined);
    const created = await POST(request("/api/admin/signup-invites", "POST", { email: "new@example.com" }), undefined);
    expect(response.status).toBe(403);
    expect(created.status).toBe(403);
  });

  it("issues a one-time login URL and lists no raw token or hash", async () => {
    const created = await POST(request("/api/admin/signup-invites", "POST", { email: "  New@Example.com " }), undefined);
    expect(created.status).toBe(201);
    const issued = await created.json() as { id: string; email: string; url: string };
    expect(issued.email).toBe("new@example.com");
    const link = new URL(issued.url);
    expect(link.origin).toBe("https://egg.example.com");
    expect(link.pathname).toBe("/login");
    const token = link.searchParams.get("invite")!;

    const listed = await GET(request("/api/admin/signup-invites", "GET"), undefined);
    const body = await listed.text();
    expect(listed.status).toBe(200);
    expect(body).toContain(issued.id);
    expect(body).not.toContain(token);
    expect(body).not.toContain("tokenHash");
    expect(body).not.toContain("token_hash");
    expect(listed.headers.get("cache-control")).toContain("no-store");
    const auditRows = await ctx.db.select().from(schema.auditLog);
    expect(auditRows.map((row) => row.action)).toEqual(expect.arrayContaining(["signup_invite.create", "signup_invite.list"]));
    expect(JSON.stringify(auditRows)).not.toContain(token);
  });
});
