import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { schema } from "@/server/db";
import { audit } from "@/server/audit";
import {
  AUDIT_KEEP_DAYS,
  AUDIT_RETENTION_DAYS,
  maybePruneAuditLog,
  pruneAuditLog,
  resetAuditRetentionForTests,
} from "@/server/audit-retention";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

beforeAll(async () => {
  ctx = await useFreshDb();
});
afterAll(async () => {
  await ctx.cleanup();
});
beforeEach(async () => {
  await ctx.db.delete(schema.auditLog);
  resetAuditRetentionForTests();
});

describe("audit levels", () => {
  it("tags ordinary entries as app-level", async () => {
    await audit("u1", "project.update", "p1");
    const row = (await ctx.db.select().from(schema.auditLog).all()).find((entry) => entry.action === "project.update");
    expect(row).toMatchObject({ level: "app", orgId: null });
  });

  it("records the organization scope", async () => {
    await audit("u1", "org.invite", "inv1", { role: "member" }, { level: "organization", orgId: "org-1" });
    const row = (await ctx.db.select().from(schema.auditLog).all()).find((entry) => entry.action === "org.invite");
    expect(row).toMatchObject({ level: "organization", orgId: "org-1" });
  });

  it("records instance-level administration", async () => {
    await audit("admin", "admin.grant", "u2", undefined, { level: "instance" });
    const row = (await ctx.db.select().from(schema.auditLog).all()).find((entry) => entry.action === "admin.grant");
    expect(row?.level).toBe("instance");
  });
});

describe("retention", () => {
  it("keeps entries at the 180-day boundary and deletes older rows at every level", async () => {
    expect(AUDIT_RETENTION_DAYS).toBe(AUDIT_KEEP_DAYS);
    expect(AUDIT_KEEP_DAYS).toBe(180);
    const now = new Date("2026-11-24T00:00:00Z");
    const at = (days: number) => new Date(now.getTime() - days * DAY_MS);
    await ctx.db.insert(schema.auditLog).values([
      { userId: "old-app", action: "x.old", level: "app", at: at(181) },
      { userId: "old-org", action: "x.old", level: "organization", orgId: "org-1", at: at(181) },
      { userId: "old-instance", action: "x.old", level: "instance", at: at(181) },
      { userId: "edge", action: "x.edge", level: "app", at: at(180) },
      { userId: "new", action: "x.new", level: "app", at: at(10) },
    ]);

    expect(await pruneAuditLog(now)).toBe(3);
    expect(await pruneAuditLog(now)).toBe(0);
    const left = (await ctx.db.select().from(schema.auditLog).all()).map((row) => row.userId);
    expect(left).toEqual(expect.arrayContaining(["edge", "new"]));
    expect(left).not.toEqual(expect.arrayContaining(["old-app", "old-org", "old-instance"]));
  });

  it("limits opportunistic pruning to one attempt per hour", async () => {
    const firstAttempt = new Date("2026-12-03T12:00:00.000Z");
    const expiredAt = new Date(firstAttempt.getTime() - 181 * DAY_MS);
    await ctx.db.insert(schema.auditLog).values({ userId: "owner", action: "first-old", at: expiredAt });

    expect(await maybePruneAuditLog(firstAttempt)).toBe(true);
    expect(await ctx.db.select().from(schema.auditLog)).toHaveLength(0);

    await ctx.db.insert(schema.auditLog).values({ userId: "owner", action: "second-old", at: expiredAt });
    expect(await maybePruneAuditLog(new Date(firstAttempt.getTime() + HOUR_MS - 1))).toBe(false);
    expect(await ctx.db.select().from(schema.auditLog)).toHaveLength(1);

    expect(await maybePruneAuditLog(new Date(firstAttempt.getTime() + HOUR_MS))).toBe(true);
    expect(await ctx.db.select().from(schema.auditLog)).toHaveLength(0);
  });

  it("prunes expired rows opportunistically without interrupting an audit write", async () => {
    const expiredAt = new Date(Date.now() - 181 * DAY_MS);
    await ctx.db.insert(schema.auditLog).values({ userId: "owner", action: "old", at: expiredAt });
    await audit("owner", "retention.test", "project-1", { source: "test" });

    const rows = await ctx.db.select().from(schema.auditLog);
    expect(rows.map((row) => row.action)).toEqual(["retention.test"]);
    expect(rows[0]).toMatchObject({
      userId: "owner",
      target: "project-1",
      meta: JSON.stringify({ source: "test" }),
    });
  });
});