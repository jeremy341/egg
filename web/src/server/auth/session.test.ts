import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { schema } from "@/server/db";
import { config, resetConfigForTests } from "@/server/config";
import { createSession, isFreshAuth, SESSION_DAYS, upsertUser, userForSessionToken } from "@/server/auth/session";
import { listSessions } from "@/server/account";
import { sha256Hex } from "@/server/crypto";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
beforeAll(async () => {
  ctx = await useFreshDb();
});
afterAll(async () => {
  await ctx.cleanup();
});
beforeEach(async () => {
  resetConfigForTests();
  vi.stubEnv("SESSION_MAX_DAYS", "");
  vi.stubEnv("SESSION_IDLE_HOURS", "");
  vi.stubEnv("SESSION_MAX_PER_USER", "");
  await ctx.db.delete(schema.auditLog);
  await ctx.db.delete(schema.users);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetConfigForTests();
});

function sessionEnv(vars: Record<string, string>) {
  for (const [name, value] of Object.entries(vars)) vi.stubEnv(name, value);
  resetConfigForTests();
}

const profile = { id: "ident!race", name: "Rae", email: "  Rae@Example.com ", slackId: null };

describe("isFreshAuth", () => {
  it("does not accept a fresh session belonging to a different user", async () => {
    const a = await upsertUser({ id: "ident!a", name: "A", email: "a@example.com", slackId: null });
    const b = await upsertUser({ id: "ident!b", name: "B", email: "b@example.com", slackId: null });
    const freshB = await createSession(b.id, null, undefined, { freshHackClubAuth: true });
    expect(await isFreshAuth(freshB.token, Date.now(), a.id)).toBe(false);
    expect(await isFreshAuth(freshB.token, Date.now(), b.id)).toBe(true);
  });

  it("rejects and removes a session after its configured idle period", async () => {
    sessionEnv({ SESSION_IDLE_HOURS: "1" });
    const user = await upsertUser({ id: "ident!idle-fresh", name: "Idle", email: null, slackId: null });
    const { token } = await createSession(user.id, null, undefined, { freshAuth: true });
    const now = new Date(Date.now() + 60 * 60 * 1000 + 1);
    await ctx.db.update(schema.sessions).set({ freshAuthAt: now }).where(eq(schema.sessions.id, sha256Hex(token)));

    expect(await isFreshAuth(token, now.getTime(), user.id)).toBe(false);
    expect(await ctx.db.select().from(schema.sessions)).toHaveLength(0);
  });
});

describe("upsertUser", () => {
  it("returns one user for two concurrent first sign-ins with the same identity", async () => {
    const [a, b] = await Promise.all([upsertUser(profile), upsertUser(profile)]);
    expect(a.id).toBe(b.id);
    expect(a.hackClubId).toBe(profile.id);
    const rows = await ctx.db.select().from(schema.users).where(eq(schema.users.hackClubId, profile.id));
    expect(rows).toHaveLength(1);
    expect(rows[0].email).toBe("rae@example.com");
  });
});

describe("session policy", () => {
  it("keeps new sessions at the 30 day default", async () => {
    sessionEnv({ SESSION_MAX_DAYS: "" });
    const user = await upsertUser({ id: "ident!default-days", name: "Default", email: null, slackId: null });
    const { token, expiresAt } = await createSession(user.id);
    const row = await ctx.db.select().from(schema.sessions).where(eq(schema.sessions.id, sha256Hex(token))).get();

    expect(SESSION_DAYS).toBe(30);
    expect(config().SESSION_MAX_DAYS).toBe(30);
    expect(expiresAt.getTime() - row!.createdAt.getTime()).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it("uses SESSION_MAX_DAYS for the absolute expiry", async () => {
    sessionEnv({ SESSION_MAX_DAYS: "7" });
    const user = await upsertUser({ id: "ident!max-days", name: "Max Days", email: null, slackId: null });
    const { token, expiresAt } = await createSession(user.id);
    const row = await ctx.db.select().from(schema.sessions).where(eq(schema.sessions.id, sha256Hex(token))).get();

    expect(expiresAt.getTime() - row!.createdAt.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it("expires idle sessions using the injected time and treats a null last use as creation", async () => {
    sessionEnv({ SESSION_IDLE_HOURS: "1" });
    const user = await upsertUser({ id: "ident!idle", name: "Idle", email: null, slackId: null });
    const { token } = await createSession(user.id);
    const now = new Date(Date.now() + 60 * 60 * 1000 + 1);
    const oldCreation = new Date(now.getTime() - 60 * 60 * 1000 - 1);
    await ctx.db
      .update(schema.sessions)
      .set({ createdAt: oldCreation, lastUsedAt: null })
      .where(eq(schema.sessions.id, sha256Hex(token)));

    expect(await userForSessionToken(token, now)).toBeNull();
    expect(await ctx.db.select().from(schema.sessions)).toHaveLength(0);
  });

  it("keeps an inactive session when the idle timeout is unset", async () => {
    const user = await upsertUser({ id: "ident!no-idle-timeout", name: "No timeout", email: null, slackId: null });
    const { token } = await createSession(user.id);
    const row = await ctx.db.select().from(schema.sessions).where(eq(schema.sessions.id, sha256Hex(token))).get();
    const now = new Date(row!.createdAt.getTime() + 2 * 60 * 60 * 1000);

    expect(await userForSessionToken(token, now)).toMatchObject({ id: user.id });
  });

  it("updates last use only after five minutes and still authenticates if that write fails", async () => {
    const user = await upsertUser({ id: "ident!last-used", name: "Last Used", email: null, slackId: null });
    const { token } = await createSession(user.id);
    const id = sha256Hex(token);
    const row = await ctx.db.select().from(schema.sessions).where(eq(schema.sessions.id, id)).get();
    const createdAt = row!.createdAt;
    const initialLastUsedAt = (row as unknown as { lastUsedAt: Date | null }).lastUsedAt;

    expect(initialLastUsedAt).toEqual(createdAt);
    const beforeThrottle = new Date(createdAt.getTime() + 5 * 60 * 1000 - 1);
    await userForSessionToken(token, beforeThrottle);
    let updated = await ctx.db.select().from(schema.sessions).where(eq(schema.sessions.id, id)).get();
    expect((updated as unknown as { lastUsedAt: Date | null }).lastUsedAt).toEqual(initialLastUsedAt);

    const afterThrottle = new Date(createdAt.getTime() + 5 * 60 * 1000 + 1);
    await userForSessionToken(token, afterThrottle);
    updated = await ctx.db.select().from(schema.sessions).where(eq(schema.sessions.id, id)).get();
    expect((updated as unknown as { lastUsedAt: Date | null }).lastUsedAt).toEqual(afterThrottle);

    await ctx.db.update(schema.sessions).set({ lastUsedAt: createdAt } as never).where(eq(schema.sessions.id, id));
    const updateSpy = vi.spyOn(ctx.db, "update").mockImplementationOnce(() => {
      throw new Error("activity write failed");
    });
    expect(await userForSessionToken(token, new Date(createdAt.getTime() + 6 * 60 * 1000))).toMatchObject({ id: user.id });
    updateSpy.mockRestore();
  });

  it("removes idle-expired rows during session creation cleanup", async () => {
    sessionEnv({ SESSION_IDLE_HOURS: "1" });
    const user = await upsertUser({ id: "ident!idle-cleanup", name: "Cleanup", email: null, slackId: null });
    const old = await createSession(user.id);
    const oldId = sha256Hex(old.token);
    const stale = new Date(Date.now() - 60 * 60 * 1000 - 1);
    await ctx.db.update(schema.sessions).set({ createdAt: stale, lastUsedAt: null }).where(eq(schema.sessions.id, oldId));

    await createSession(user.id);

    expect(await ctx.db.select().from(schema.sessions).where(eq(schema.sessions.id, oldId))).toHaveLength(0);
  });

  it("trims the oldest sessions for that user and audits the count", async () => {
    sessionEnv({ SESSION_MAX_PER_USER: "2" });
    const owner = await upsertUser({ id: "ident!capped", name: "Capped", email: null, slackId: null });
    const other = await upsertUser({ id: "ident!uncapped", name: "Other", email: null, slackId: null });
    const oldest = await createSession(owner.id);
    const second = await createSession(owner.id);
    const otherSession = await createSession(other.id);
    const oldestId = sha256Hex(oldest.token);
    const secondId = sha256Hex(second.token);
    const oldestAt = new Date(Date.now() - 2 * 60 * 1000);
    const secondAt = new Date(Date.now() - 60 * 1000);
    await ctx.db.update(schema.sessions).set({ createdAt: oldestAt }).where(eq(schema.sessions.id, oldestId));
    await ctx.db.update(schema.sessions).set({ createdAt: secondAt }).where(eq(schema.sessions.id, secondId));

    const newest = await createSession(owner.id);
    const ownerRows = await ctx.db.select().from(schema.sessions).where(eq(schema.sessions.userId, owner.id));
    const otherRows = await ctx.db.select().from(schema.sessions).where(eq(schema.sessions.userId, other.id));
    const auditRows = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "account.session_trimmed"));

    expect(ownerRows.map((row) => row.id)).toEqual(expect.arrayContaining([
      secondId,
      sha256Hex(newest.token),
    ]));
    expect(ownerRows).toHaveLength(2);
    expect(ownerRows.some((row) => row.id === oldestId)).toBe(false);
    expect(otherRows.map((row) => row.id)).toContain(sha256Hex(otherSession.token));
    expect(JSON.parse(auditRows[0].meta ?? "{}")).toMatchObject({ count: 1 });
  });

  it("shows last use in the account session list", async () => {
    const user = await upsertUser({ id: "ident!list-last-used", name: "List", email: null, slackId: null });
    const { token } = await createSession(user.id);
    const rows = await listSessions(user.id, token);
    const lastUsedAt = (rows[0] as unknown as { lastUsedAt: Date }).lastUsedAt;

    expect(lastUsedAt).toBeInstanceOf(Date);
    expect(lastUsedAt).toEqual(rows[0].createdAt);
  });
});
