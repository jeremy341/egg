import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as dbModule from "@/server/db";
import { useFreshDb } from "@/server/test/db";
import { HttpError } from "@/server/http";
import {
  RATE_LIMITS,
  enforcePersistentRateLimit,
  enforceRateLimit,
  rateLimiter,
} from "@/server/rate-limit";

const EMAIL_AND_IP = "private-person@example.test:203.0.113.42";
let ctx: Awaited<ReturnType<typeof useFreshDb>>;

beforeAll(async () => {
  ctx = await useFreshDb();
});

beforeEach(async () => {
  rateLimiter().clear();
  await ctx.db.run("DELETE FROM rate_limit_hits");
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  rateLimiter().clear();
  await ctx.cleanup();
});

describe("persistent authentication rate limits", () => {
  it("keeps the sign-in cap after the in-memory limiter is cleared", async () => {
    for (let i = 0; i < RATE_LIMITS.signIn.limit; i++) {
      enforceRateLimit("signIn", EMAIL_AND_IP);
      await enforcePersistentRateLimit("signIn", EMAIL_AND_IP);
    }

    rateLimiter().clear(); // Simulate a process restart.
    expect(() => enforceRateLimit("signIn", EMAIL_AND_IP)).not.toThrow();
    await expect(enforcePersistentRateLimit("signIn", EMAIL_AND_IP)).rejects.toMatchObject({
      status: 429,
      code: "rate_limited",
    });
  });

  it("keeps independent keys separate", async () => {
    for (let i = 0; i < RATE_LIMITS.signIn.limit; i++) {
      await enforcePersistentRateLimit("signIn", "first@example.test");
    }

    await expect(enforcePersistentRateLimit("signIn", "first@example.test")).rejects.toBeInstanceOf(HttpError);
    await expect(enforcePersistentRateLimit("signIn", "second@example.test")).resolves.toBeUndefined();
  });

  it("uses the configured password and administrator limits", async () => {
    for (let i = 0; i < RATE_LIMITS.passwordEmailSlow.limit; i++) {
      await enforcePersistentRateLimit("passwordEmailSlow", "password-account-digest");
    }
    await expect(enforcePersistentRateLimit("passwordEmailSlow", "password-account-digest")).rejects.toBeInstanceOf(HttpError);

    for (let i = 0; i < RATE_LIMITS.adminGrant.limit; i++) {
      await enforcePersistentRateLimit("adminGrant", "administrator-id");
    }
    await expect(enforcePersistentRateLimit("adminGrant", "administrator-id")).rejects.toBeInstanceOf(HttpError);
  });

  it("starts a new fixed window after the configured duration", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      for (let i = 0; i < RATE_LIMITS.signIn.limit; i++) {
        await enforcePersistentRateLimit("signIn", "window@example.test");
      }
      await expect(enforcePersistentRateLimit("signIn", "window@example.test")).rejects.toBeInstanceOf(HttpError);

      vi.advanceTimersByTime(RATE_LIMITS.signIn.windowMs);
      await expect(enforcePersistentRateLimit("signIn", "window@example.test")).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stores only a SHA-256 key hash", async () => {
    await enforcePersistentRateLimit("signIn", EMAIL_AND_IP);
    const result = await ctx.db.all<{ bucket: string; key_hash: string }>(
      "SELECT bucket, key_hash FROM rate_limit_hits"
    );

    expect(result).toHaveLength(1);
    expect(result[0].bucket).toBe("signIn");
    expect(result[0].key_hash).not.toContain("private-person@example.test");
    expect(result[0].key_hash).not.toContain("203.0.113.42");
    expect(result[0].key_hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("counts concurrent checks atomically", async () => {
    await Promise.all(
      Array.from({ length: RATE_LIMITS.signIn.limit }, () => enforcePersistentRateLimit("signIn", "parallel@example.test"))
    );
    const rows = await ctx.db.all<{ count: number }>("SELECT count FROM rate_limit_hits");

    expect(rows).toEqual([{ count: RATE_LIMITS.signIn.limit }]);
    await expect(enforcePersistentRateLimit("signIn", "parallel@example.test")).rejects.toBeInstanceOf(HttpError);
  });

  it("fails open when the database is unavailable and leaves the in-memory gate effective", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(dbModule, "getDb").mockRejectedValue(new Error("database unavailable"));

    for (let i = 0; i < RATE_LIMITS.signIn.limit; i++) {
      enforceRateLimit("signIn", "fallback@example.test");
      await expect(enforcePersistentRateLimit("signIn", "fallback@example.test")).resolves.toBeUndefined();
    }
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(() => enforceRateLimit("signIn", "fallback@example.test")).toThrow(HttpError);
  });

  it("returns a Retry-After header when the persistent cap is reached", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      for (let i = 0; i < RATE_LIMITS.signIn.limit; i++) {
        await enforcePersistentRateLimit("signIn", "retry@example.test");
      }

      let err: unknown;
      try {
        await enforcePersistentRateLimit("signIn", "retry@example.test");
      } catch (error) {
        err = error;
      }
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(429);
      expect(Number((err as HttpError).headers?.["Retry-After"])).toBe(RATE_LIMITS.signIn.windowMs / 1000);
    } finally {
      vi.useRealTimers();
    }
  });
});
