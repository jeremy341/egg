import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { resetConfigForTests } from "@/server/config";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";
import { createSignupInvite } from "@/server/signup-invites";
import { provisionUser } from "@/server/auth/provision-user";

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
  vi.stubEnv("SIGNUP_MODE", "invite_only");
  resetConfigForTests();
  await ctx.db.delete(schema.signupInvites);
  await ctx.db.delete(schema.auditLog);
  await ctx.db.delete(schema.instanceAdmins);
  await ctx.db.delete(schema.users);
  const admin = await upsertUser({ id: "provision-admin", name: "Admin", email: "admin@example.com", slackId: null });
  adminId = admin.id;
  vi.stubEnv("SECURITY_REPORT_ADMIN_ID", adminId);
  resetConfigForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

const profile = (id: string, email: string | null) => ({ id, name: "Provider User", email, slackId: null, emailVerified: true });

describe("provider signup provisioning", () => {
  it("requires an invite for a new identity and leaves no partial user behind", async () => {
    await expect(provisionUser(profile("provider:new", "new@example.com"))).rejects.toMatchObject({
      code: "signup_invite_invalid",
    });
    expect(await ctx.db.select().from(schema.users)).toHaveLength(1);
  });

  it("consumes an email-matched invite in the same transaction that creates the identity", async () => {
    const invite = await createSignupInvite(adminId, { email: " New@Example.com " });
    const token = new URL(invite.url).searchParams.get("invite")!;
    const user = await provisionUser(profile("provider:matched", "NEW@example.com"), token);
    const [row] = await ctx.db.select().from(schema.signupInvites).where(eq(schema.signupInvites.id, invite.id));

    expect(user.email).toBe("new@example.com");
    expect(row.usedAt).toBeInstanceOf(Date);
    expect(row.usedBy).toBe(user.id);
    const auditRows = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "signup_invite.accept"));
    expect(auditRows).toHaveLength(1);
  });

  it("uses one generic error for a mismatched or already-used invite", async () => {
    const invite = await createSignupInvite(adminId, { email: "new@example.com" });
    const token = new URL(invite.url).searchParams.get("invite")!;
    const mismatch = await provisionUser(profile("provider:mismatch", "other@example.com"), token).catch((error: unknown) => error);
    const first = await provisionUser(profile("provider:first", "new@example.com"), token);
    const reused = await provisionUser(profile("provider:second", "new@example.com"), token).catch((error: unknown) => error);

    expect(mismatch).toMatchObject({ code: "signup_invite_invalid" });
    expect((mismatch as Error).message).toBe((reused as Error).message);
    expect((reused as Error).message).toBeTruthy();
    expect(first.email).toBe("new@example.com");
    expect(await ctx.db.select().from(schema.users)).toHaveLength(2);
  });

  it("lets an existing provider identity sign in without an invite", async () => {
    const existing = await upsertUser({
      id: "provider:existing", name: "Earlier Name", email: "old@example.com", slackId: null,
    });

    const refreshed = await provisionUser(profile("provider:existing", "existing@example.com"));

    expect(refreshed).toMatchObject({ id: existing.id, email: "existing@example.com" });
    expect(await ctx.db.select().from(schema.signupInvites)).toHaveLength(0);
    expect(await ctx.db.select().from(schema.users)).toHaveLength(2);
  });

  it("does not let an email-less local identity use an invite addressed to someone else", async () => {
    const invite = await createSignupInvite(adminId, { email: "owner@example.com" });
    const token = new URL(invite.url).searchParams.get("invite")!;

    await expect(provisionUser(profile("local:owner", null), token)).rejects.toMatchObject({
      code: "signup_invite_invalid",
    });
    expect(await ctx.db.select().from(schema.users)).toHaveLength(1);
  });
});
