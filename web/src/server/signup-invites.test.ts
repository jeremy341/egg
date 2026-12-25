import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { resetConfigForTests } from "@/server/config";
import { sha256Hex } from "@/server/crypto";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { SECURITY_EVENT_TYPES } from "@/server/security-events";
import { useFreshDb } from "@/server/test/db";
import {
  consumeSignupInvite,
  createSignupInvite,
  isSignupInviteValid,
  listSignupInvites,
  revokeSignupInvite,
} from "@/server/signup-invites";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let adminId: string;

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
  await ctx.db.delete(schema.signupInvites);
  await ctx.db.delete(schema.auditLog);
  await ctx.db.delete(schema.instanceAdmins);
  await ctx.db.delete(schema.users);
  const admin = await upsertUser({ id: "invite-admin", name: "Admin", email: "admin@example.com", slackId: null });
  adminId = admin.id;
  await ctx.db.insert(schema.instanceAdmins).values({ userId: adminId, grantedBy: adminId, grantedAt: new Date() });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetConfigForTests();
});

describe("signup invites", () => {
  it("emits a listed event when an invite is created", async () => {
    vi.stubEnv("SECURITY_EVENT_WEBHOOK_URL", "https://events.example.test/hook");
    resetConfigForTests();
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      void url;
      void init;
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await createSignupInvite(adminId, { email: "new@example.com" });

    expect(fetchMock).toHaveBeenCalledOnce();
    const event = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(event).toMatchObject({ type: "signup_invite.created", userId: adminId });
    expect(SECURITY_EVENT_TYPES).toContain(event.type);
  });

  it("stores only a SHA-256 hash and returns the raw login URL once", async () => {
    const issued = await createSignupInvite(adminId, { email: "  New.Person@Example.com  " });
    const token = new URL(issued.url).searchParams.get("invite");

    expect(issued.email).toBe("new.person@example.com");
    expect(new URL(issued.url).origin).toBe("https://egg.example.com");
    expect(new URL(issued.url).pathname).toBe("/login");
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [row] = await ctx.db.select().from(schema.signupInvites).where(eq(schema.signupInvites.id, issued.id));
    expect(row.tokenHash).toBe(sha256Hex(token!));
    expect(JSON.stringify(row)).not.toContain(token!);
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it("lists invite metadata without returning any token material", async () => {
    const issued = await createSignupInvite(adminId, { email: "new@example.com" });
    const listed = await listSignupInvites(adminId);

    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: issued.id, email: "new@example.com" });
    expect(JSON.stringify(listed)).not.toContain(new URL(issued.url).searchParams.get("invite")!);
    expect(JSON.stringify(listed)).not.toContain(sha256Hex(new URL(issued.url).searchParams.get("invite")!));
  });

  it("allows only instance administrators to list invites", async () => {
    await expect(listSignupInvites("ordinary-user")).rejects.toMatchObject({ status: 403 });
  });

  it("revokes an unused invite so its token cannot be checked or consumed", async () => {
    const issued = await createSignupInvite(adminId, { email: "new@example.com" });
    const token = new URL(issued.url).searchParams.get("invite")!;

    expect(await revokeSignupInvite(adminId, issued.id)).toMatchObject({ id: issued.id, revoked: true });
    expect(await isSignupInviteValid(token)).toBe(false);
  });

  it("rejects expired invite tokens", async () => {
    const issued = await createSignupInvite(adminId, { email: "new@example.com" });
    const token = new URL(issued.url).searchParams.get("invite")!;
    await ctx.db.update(schema.signupInvites)
      .set({ expiresAt: new Date(Date.now() - 1) })
      .where(eq(schema.signupInvites.id, issued.id));

    expect(await isSignupInviteValid(token)).toBe(false);
  });

  it("allows only one concurrent transaction to consume an invite", async () => {
    const issued = await createSignupInvite(adminId, { email: "new@example.com" });
    const token = new URL(issued.url).searchParams.get("invite")!;
    const outcomes = await Promise.allSettled([
      ctx.db.transaction((tx) => consumeSignupInvite(tx, "new@example.com", token, adminId)),
      ctx.db.transaction((tx) => consumeSignupInvite(tx, "new@example.com", token, adminId)),
    ]);

    expect(outcomes.filter((result) => result.status === "fulfilled" && result.value)).toHaveLength(1);
    expect(await isSignupInviteValid(token)).toBe(false);
    const [row] = await ctx.db.select().from(schema.signupInvites).where(eq(schema.signupInvites.id, issued.id));
    expect(row.usedAt).toBeInstanceOf(Date);
    expect(row.usedBy).toBeTruthy();
  });
});
