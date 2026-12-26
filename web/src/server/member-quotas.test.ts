import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";
import { readMemberBudget, setMemberBudget } from "@/server/member-quotas";
import { resourceLimitsFor, setProjectResourceLimits } from "@/server/project-limits";
import { confirmProjectMove, previewProjectMove } from "@/server/project-move";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
const t0 = new Date("2026-12-01T12:00:00Z");
let seq = 0;

beforeAll(async () => {
  ctx = await useFreshDb();
  const ids = ["owner", "admin", "member", "other", "outsider"];
  await ctx.db.insert(schema.users).values(ids.map((id) => ({ id, hackClubId: id, name: id, email: `${id}@example.com`, createdAt: t0 })));
  await ctx.db.insert(schema.servers).values({ id: "s", userId: "owner", nestUsername: "owner", host: "host", publicKey: "key", privateKeyEnc: "sealed", keyFingerprint: "fp", createdAt: t0 });
  await ctx.db.insert(schema.organizations).values([
    { id: "orgX", name: "X", slug: "x", ownerId: "owner", createdAt: t0, updatedAt: t0 },
    { id: "orgY", name: "Y", slug: "y", ownerId: "owner", createdAt: t0, updatedAt: t0 },
  ]);
  await ctx.db.insert(schema.orgMembers).values([
    { orgId: "orgX", userId: "owner", role: "owner", createdAt: t0 },
    { orgId: "orgX", userId: "admin", role: "admin", createdAt: t0 },
    { orgId: "orgX", userId: "member", role: "member", createdAt: t0 },
    { orgId: "orgX", userId: "other", role: "member", createdAt: t0 },
    { orgId: "orgY", userId: "owner", role: "owner", createdAt: t0 },
  ]);
});
afterAll(async () => ctx.cleanup());

/** A project owned by `owner` in `orgId` (or personal when null), with no ceilings yet. */
async function project(orgId: string | null, owner = "member") {
  const id = `q${++seq}`;
  await ctx.db.insert(schema.projects).values({
    id, userId: owner, serverId: "s", slug: id, name: id, orgId, repoUrl: "https://github.com/a/b", runtime: "node", port: 3000, createdAt: t0, updatedAt: t0,
  });
  return id;
}

const ceilingsOf = async (id: string) =>
  ctx.db.select().from(schema.projectResourceLimits).where(eq(schema.projectResourceLimits.projectId, id)).get();

describe("a member's budget in an organization", () => {
  it("without a budget, a member's project ceilings are set exactly as before", async () => {
    const id = await project("orgX", "member");
    await expect(setProjectResourceLimits("member", id, { cpuCores: 4, memoryLimitMb: 2048 })).resolves.toMatchObject({ cpuCores: 4, memoryLimitMb: 2048 });
    await expect(resourceLimitsFor(id)).resolves.toEqual({ cpuCores: 4, memoryLimitMb: 2048 });
    // Clear it again so this project does not count against the budgets the later tests set.
    await setProjectResourceLimits("member", id, { cpuCores: null, memoryLimitMb: null });
  });

  it("caps the sum of a member's ceilings, and a change over it is refused with nothing written", async () => {
    await setMemberBudget("admin", "orgX", "member", { cpuCores: 2 });
    const a = await project("orgX", "member");
    const b = await project("orgX", "member");
    await setProjectResourceLimits("member", a, { cpuCores: 1.5 });

    await expect(setProjectResourceLimits("member", b, { cpuCores: 1 })).rejects.toMatchObject({ status: 409 });
    expect(await ceilingsOf(b)).toBeUndefined();

    // Exactly at the budget is allowed. Hundredths keep 1.5 + 0.5 from drifting past 2.
    await expect(setProjectResourceLimits("member", b, { cpuCores: 0.5 })).resolves.toMatchObject({ cpuCores: 0.5 });
  });

  it("refuses clearing a ceiling that a budget covers, and refuses a deploy whose project has none", async () => {
    // The budget covers CPU, and this project has no CPU ceiling, so clearing it again is refused too.
    const a = await project("orgX", "member");
    await expect(setProjectResourceLimits("member", a, { cpuCores: null })).rejects.toMatchObject({ status: 409 });

    const bare = await project("orgX", "member");
    await expect(resourceLimitsFor(bare)).rejects.toMatchObject({ status: 409 });
  });

  it("refuses a budget set below what the member already reserves, and stores nothing", async () => {
    const d = await project("orgX", "other");
    await setProjectResourceLimits("other", d, { cpuCores: 3 });
    await expect(setMemberBudget("admin", "orgX", "other", { cpuCores: 2 })).rejects.toMatchObject({ status: 409 });
    expect((await readMemberBudget("admin", "orgX", "other")).budget.cpuCores).toBeNull();
  });

  it("a move into an organization whose budget the project would exceed is refused, and succeeds once the budget covers it", async () => {
    const id = await project(null, "owner");
    await setProjectResourceLimits("owner", id, { cpuCores: 2 });
    await setMemberBudget("owner", "orgY", "owner", { cpuCores: 1 });

    await expect(previewProjectMove("owner", id, "orgY")).rejects.toMatchObject({ status: 409 });
    await expect(confirmProjectMove("owner", id, "orgY", "0".repeat(64))).rejects.toMatchObject({ status: 409 });

    await setMemberBudget("owner", "orgY", "owner", { cpuCores: 2 });
    const preview = await previewProjectMove("owner", id, "orgY");
    await confirmProjectMove("owner", id, "orgY", preview.digest);
    const row = await ctx.db.select({ orgId: schema.projects.orgId }).from(schema.projects).where(eq(schema.projects.id, id)).get();
    expect(row?.orgId).toBe("orgY");
  });

  it("only owners and admins set budgets, and a member reads only their own", async () => {
    await expect(setMemberBudget("member", "orgX", "member", { cpuCores: 1 })).rejects.toMatchObject({ status: 403 });
    await expect(readMemberBudget("member", "orgX", "member")).resolves.toMatchObject({ budget: { cpuCores: 2 } });
    await expect(readMemberBudget("member", "orgX", "other")).rejects.toMatchObject({ status: 403 });
    await expect(readMemberBudget("outsider", "orgX", "member")).rejects.toMatchObject({ status: 404 });
  });
});
