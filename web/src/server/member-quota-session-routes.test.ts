import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";

vi.mock("@/server/auth/current", () => ({ getCurrentUser: vi.fn(), requireUser: vi.fn() }));

import { getCurrentUser } from "@/server/auth/current";
import { GET, PUT } from "@/app/api/orgs/[id]/members/[userId]/resource-quota/route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
const t0 = new Date("2026-12-01T12:00:00Z");
const ORIGIN = "http://localhost:3000";
const req = (method: string, body?: unknown) =>
  new NextRequest(`${ORIGIN}/api/orgs/o/members/x/resource-quota`, {
    method,
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const of = (userId: string) => ({ params: Promise.resolve({ id: "o", userId }) });
const as = (id: string | null) => vi.mocked(getCurrentUser).mockResolvedValue((id ? { id } : null) as never);

beforeAll(async () => {
  ctx = await useFreshDb();
  await ctx.db.insert(schema.users).values(["owner", "member", "other", "outsider"].map((id) => ({ id, hackClubId: id, name: id, email: null, createdAt: t0 })));
  await ctx.db.insert(schema.organizations).values({ id: "o", name: "O", slug: "o", ownerId: "owner", createdAt: t0, updatedAt: t0 });
  await ctx.db.insert(schema.orgMembers).values([
    { orgId: "o", userId: "owner", role: "owner", createdAt: t0 },
    { orgId: "o", userId: "member", role: "member", createdAt: t0 },
    { orgId: "o", userId: "other", role: "member", createdAt: t0 },
  ]);
});
afterAll(async () => ctx.cleanup());

describe("member budget routes", () => {
  it("let an owner set a budget and the member read only their own", async () => {
    as("owner");
    expect((await PUT(req("PUT", { cpuCores: 2 }), of("member"))).status).toBe(200);
    as("member");
    await expect((await GET(req("GET"), of("member"))).json()).resolves.toMatchObject({ budget: { cpuCores: 2 } });
    expect((await GET(req("GET"), of("other"))).status).toBe(403);
    expect((await PUT(req("PUT", { cpuCores: 8 }), of("member"))).status).toBe(403);
  });

  it("refuse outsiders and the signed out", async () => {
    for (const [who, status] of [[null, 401], ["outsider", 404]] as const) {
      as(who);
      expect((await GET(req("GET"), of("member"))).status).toBe(status);
      expect((await PUT(req("PUT", { cpuCores: 1 }), of("member"))).status).toBe(status);
    }
  });
});
