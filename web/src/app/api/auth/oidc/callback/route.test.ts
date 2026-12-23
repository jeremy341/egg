import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { resetConfigForTests } from "@/server/config";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";
import { createSignupInvite } from "@/server/signup-invites";

vi.mock("@/server/auth/oidc", async (original) => ({
  ...(await original<typeof import("@/server/auth/oidc")>()),
  completeOidcLogin: vi.fn(),
}));

vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: async () => undefined,
}));

import { completeOidcLogin } from "@/server/auth/oidc";
import { GET as callback } from "@/app/api/auth/oidc/callback/route";

const APP = "https://egg.example.com";
const stateCookie = (value: object) => `__Host-egg_oauth=${encodeURIComponent(JSON.stringify(value))}`;
const req = (cookie: string) => new NextRequest(`${APP}/api/auth/oidc/callback?code=c&state=st`, { headers: { cookie } });

let ctx: Awaited<ReturnType<typeof useFreshDb>>;

beforeAll(async () => {
  ctx = await useFreshDb();
});

afterAll(async () => {
  await ctx.cleanup();
});

beforeEach(async () => {
  vi.stubEnv("APP_URL", APP);
  vi.stubEnv("AUTH_OIDC_ISSUER", "https://identity.example.com");
  vi.stubEnv("AUTH_OIDC_CLIENT_ID", "client-id");
  vi.stubEnv("AUTH_OIDC_CLIENT_SECRET", "client-secret");
  vi.stubEnv("SECURITY_REPORT_ADMIN_ID", "");
  vi.stubEnv("SIGNUP_MODE", "");
  resetConfigForTests();
  rateLimiter().clear();
  await ctx.db.delete(schema.rateLimitHits);
  vi.mocked(completeOidcLogin).mockReset();
  await ctx.db.delete(schema.signupInvites);
  await ctx.db.delete(schema.auditLog);
  await ctx.db.delete(schema.sessions);
  await ctx.db.delete(schema.instanceAdmins);
  await ctx.db.delete(schema.users);
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

async function inviteFor(email: string) {
  const admin = await upsertUser({ id: "oidc-invite-admin", name: "Admin", email: "admin@example.com", slackId: null });
  vi.stubEnv("SECURITY_REPORT_ADMIN_ID", admin.id);
  vi.stubEnv("SIGNUP_MODE", "invite_only");
  resetConfigForTests();
  return createSignupInvite(admin.id, { email });
}

describe("OpenID Connect signup invites", () => {
  it("matches the invite against the provider email and consumes it atomically", async () => {
    const invite = await inviteFor("rae@example.com");
    const token = new URL(invite.url).searchParams.get("invite")!;
    vi.mocked(completeOidcLogin).mockResolvedValue({
      id: "oidc:provider:rae", name: "Rae", email: "Rae@Example.com", emailVerified: true, slackId: null,
    });

    const response = await callback(req(`${stateCookie({ s: "st", v: "v", k: "oidc", x: "nonce" })}; egg_invite=${token}`));

    expect(new URL(response.headers.get("location")!).pathname).toBe("/projects");
    const [user] = await ctx.db.select().from(schema.users).where(eq(schema.users.hackClubId, "oidc:provider:rae"));
    const [row] = await ctx.db.select().from(schema.signupInvites).where(eq(schema.signupInvites.id, invite.id));
    expect(user.email).toBe("rae@example.com");
    expect(row.usedBy).toBe(user.id);
  });

  it("returns the same invite error when the provider email does not match", async () => {
    const invite = await inviteFor("other@example.com");
    const token = new URL(invite.url).searchParams.get("invite")!;
    vi.mocked(completeOidcLogin).mockResolvedValue({
      id: "oidc:provider:rae", name: "Rae", email: "rae@example.com", emailVerified: true, slackId: null,
    });

    const response = await callback(req(`${stateCookie({ s: "st", v: "v", k: "oidc", x: "nonce" })}; egg_invite=${token}`));

    expect(response.headers.get("location")).toContain("error=signup_invite_invalid");
    expect(await ctx.db.select().from(schema.users)).toHaveLength(1);
  });

  it("lets an existing OIDC identity sign in without consuming an invite", async () => {
    const admin = await upsertUser({ id: "oidc-invite-admin-existing", name: "Admin", email: "admin@example.com", slackId: null });
    vi.stubEnv("SECURITY_REPORT_ADMIN_ID", admin.id);
    vi.stubEnv("SIGNUP_MODE", "invite_only");
    resetConfigForTests();
    const existing = await upsertUser({ id: "oidc:provider:existing", name: "Earlier", email: "old@example.com", slackId: null });
    vi.mocked(completeOidcLogin).mockResolvedValue({
      id: "oidc:provider:existing", name: "Rae", email: "rae@example.com", emailVerified: true, slackId: null,
    });

    const response = await callback(req(stateCookie({ s: "st", v: "v", k: "oidc", x: "nonce" })));

    expect(new URL(response.headers.get("location")!).pathname).toBe("/projects");
    const [user] = await ctx.db.select().from(schema.users).where(eq(schema.users.id, existing.id));
    expect(user.email).toBe("rae@example.com");
    expect(await ctx.db.select().from(schema.signupInvites)).toHaveLength(0);
  });
});
