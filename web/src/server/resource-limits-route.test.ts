import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";
import { setMemberBudget } from "@/server/member-quotas";
import { resourceLimitsFor } from "@/server/project-limits";
import { explainFailure } from "@/lib/deploy-timeline";

let signedIn = "member";
vi.mock("@/server/auth/current", () => ({ getCurrentUser: async () => ({ id: signedIn }) }));
const { GET, PUT } = await import("@/app/api/projects/[id]/resource-limits/route");

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
const t0 = new Date("2026-12-01T12:00:00Z");
const params = { params: Promise.resolve({ id: "p" }) };
const url = "http://localhost/api/projects/p/resource-limits";
const put = (body: unknown) =>
  PUT(new NextRequest(url, { method: "PUT", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), params);

beforeAll(async () => {
  ctx = await useFreshDb();
  await ctx.db.insert(schema.users).values(["admin", "member"].map((id) => ({ id, hackClubId: id, name: id, email: `${id}@example.com`, createdAt: t0 })));
  await ctx.db.insert(schema.servers).values({ id: "s", userId: "admin", nestUsername: "admin", host: "host", publicKey: "key", privateKeyEnc: "sealed", keyFingerprint: "fp", createdAt: t0 });
  await ctx.db.insert(schema.organizations).values({ id: "org", name: "Org", slug: "org", ownerId: "admin", createdAt: t0, updatedAt: t0 });
  await ctx.db.insert(schema.orgMembers).values([
    { orgId: "org", userId: "admin", role: "owner", createdAt: t0 },
    { orgId: "org", userId: "member", role: "member", createdAt: t0 },
  ]);
  await ctx.db.insert(schema.projects).values({
    id: "p", userId: "member", serverId: "s", slug: "p", name: "p", orgId: "org", repoUrl: "https://github.com/a/b", runtime: "node", port: 3000, createdAt: t0, updatedAt: t0,
  });
  await setMemberBudget("admin", "org", "member", { memoryLimitMb: 512 });
});
afterAll(async () => ctx.cleanup());

describe("the dashboard's resource limits", () => {
  it("lets the owner fix a budget block, refuses going over in words, and hides it from anyone else", async () => {
    const refused = await resourceLimitsFor("p").then(() => "", (e: Error) => e.message);
    // The deploy failure says where to fix it instead of the neutral "read the log".
    expect(explainFailure({ error: refused }).message).toContain("under Resource limits in the project's Settings");

    const over = await put({ memoryLimitMb: 1024 });
    expect(over.status).toBe(409);
    expect((await over.json()).error.message).toContain("over the owner's budget of 512 MB");

    const saved = await (await put({ memoryLimitMb: 256 })).json();
    expect(saved).toMatchObject({ limits: { memoryLimitMb: 256 }, budget: { budget: { memoryLimitMb: 512 }, usage: { memoryLimitMb: 256 } } });

    // The same owner-only check as the API, even for the organization's owner.
    signedIn = "admin";
    expect((await GET(new NextRequest(url), params)).status).toBe(404);
    expect((await put({ memoryLimitMb: 128 })).status).toBe(404);
  });
});
