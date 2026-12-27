import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { resetConfigForTests } from "@/server/config";
import type { SessionUser } from "@/server/auth/session";
import { createSession, upsertUser } from "@/server/auth/session";
import { rateLimiter } from "@/server/rate-limit";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";
import { createSignupInvite } from "@/server/signup-invites";

vi.mock("@/server/http", async (original) => ({
  ...(await original<typeof import("@/server/http")>()),
  authed: vi.fn(),
}));

import { authed } from "@/server/http";
import { DELETE } from "@/app/api/admin/signup-invites/[id]/route";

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
  admin = await upsertUser({ id: "signup-invite-admin-delete", name: "Admin", email: "admin@example.com", slackId: null });
  await ctx.db.insert(schema.instanceAdmins).values({ userId: admin.id, grantedBy: admin.id, grantedAt: new Date() });
  vi.mocked(authed).mockResolvedValue(admin);
  session = (await createSession(admin.id, null, undefined, { freshAuth: true })).token;
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

it("lets an administrator revoke an unused invite", async () => {
  const invite = await createSignupInvite(admin.id, { email: "new@example.com" });
  const response = await DELETE(
    new NextRequest(`https://egg.example.com/api/admin/signup-invites/${invite.id}`, {
      method: "DELETE",
      headers: { origin: "https://egg.example.com", cookie: `__Host-egg_session=${session}` },
    }),
    { params: Promise.resolve({ id: invite.id }) },
  );

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ id: invite.id, revoked: true });
  const auditRows = await ctx.db.select().from(schema.auditLog);
  expect(auditRows.map((row) => row.action)).toContain("signup_invite.revoke");
});

it("does not let a signed-in non-administrator revoke an invite", async () => {
  const invite = await createSignupInvite(admin.id, { email: "new@example.com" });
  vi.mocked(authed).mockResolvedValue({ id: "ordinary-user", name: "User", email: null, hackClubId: "user" });
  const response = await DELETE(
    new NextRequest(`https://egg.example.com/api/admin/signup-invites/${invite.id}`, {
      method: "DELETE",
      headers: { origin: "https://egg.example.com", cookie: `__Host-egg_session=${session}` },
    }),
    { params: Promise.resolve({ id: invite.id }) },
  );

  expect(response.status).toBe(403);
});
