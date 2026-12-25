import { createClient } from "@libsql/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runCleanupOnce } from "@/server/cleanup";
import { claimNextJob } from "@/server/jobs";
import { runHealthPass } from "@/server/monitor";
import { useFreshDb } from "@/server/test/db";

/** The timers that fire every few seconds find nothing to do nearly every time. */

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
beforeAll(async () => {
  ctx = await useFreshDb();
});
afterAll(async () => {
  await ctx.cleanup();
});

it("finds nothing to do without taking the write lock", async () => {
  // Another process (the worker, or the web app) is in the middle of a write.
  const other = createClient({ url: process.env.DATABASE_URL as string });
  const lock = await other.transaction("write");
  try {
    await expect(claimNextJob("idle")).resolves.toBeNull();
    await expect(runCleanupOnce()).resolves.toBeNull();
    await expect(runHealthPass()).resolves.toBe(0);
  } finally {
    await lock.rollback();
    other.close();
  }
}, 30_000);
