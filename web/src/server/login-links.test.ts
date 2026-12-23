import { eq } from "drizzle-orm";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { sha256Hex } from "@/server/crypto";
import { useFreshDb } from "@/server/test/db";
import { createLoginLink, redeemLoginLink } from "@/server/login-links";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let sequence = 0;

beforeAll(async () => {
  ctx = await useFreshDb();
});

afterAll(async () => {
  await ctx.cleanup();
});

async function user() {
  sequence += 1;
  return upsertUser({
    id: `login-link-test-${sequence}`,
    name: "Login Link Test",
    email: `login-link-${sequence}@example.test`,
    slackId: null,
  });
}

describe("one-time login links", () => {
  it("stores only a SHA-256 token hash and redeems the token for its account", async () => {
    const account = await user();
    const token = await createLoginLink(account.id, { createdBy: account.id });
    const row = await ctx.db.select().from(schema.loginLinks).where(eq(schema.loginLinks.userId, account.id)).get();

    expect(token).toHaveLength(43);
    expect(row?.tokenHash).toBe(sha256Hex(token));
    expect(row?.tokenHash).not.toBe(token);
    expect(await redeemLoginLink(token)).toBe(account.id);
  });

  it("refuses an already redeemed token", async () => {
    const account = await user();
    const token = await createLoginLink(account.id, { createdBy: account.id });

    expect(await redeemLoginLink(token)).toBe(account.id);
    expect(await redeemLoginLink(token)).toBeNull();
  });

  it("refuses an expired token", async () => {
    const account = await user();
    const token = await createLoginLink(account.id, { createdBy: account.id, ttlMs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(await redeemLoginLink(token)).toBeNull();
  });

  it("lets only one of two concurrent requests redeem a token", async () => {
    const account = await user();
    const token = await createLoginLink(account.id, { createdBy: account.id });

    const results = await Promise.all([redeemLoginLink(token), redeemLoginLink(token)]);
    expect(results.filter((result) => result === account.id)).toHaveLength(1);
    expect(results.filter((result) => result === null)).toHaveLength(1);
  });

  it("returns the same null result for a token that was never issued", async () => {
    expect(await redeemLoginLink("not-a-login-token")).toBeNull();
  });
});
