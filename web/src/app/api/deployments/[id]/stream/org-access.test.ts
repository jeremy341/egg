import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";

vi.mock("@/server/http", async (load) => ({
  ...await load<typeof import("@/server/http")>(),
  authed: async () => ({ id: "admin" }),
}));
vi.mock("@/server/auth/session", async (load) => ({
  ...await load<typeof import("@/server/auth/session")>(),
  userForSessionToken: async () => ({ id: "admin" }),
}));

import { GET } from "@/app/api/deployments/[id]/stream/route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
beforeAll(async () => {
  ctx = await useFreshDb();
  const now = new Date();
  await ctx.db.insert(schema.users).values([
    { id: "owner", hackClubId: "owner", name: "Owner", createdAt: now },
    { id: "admin", hackClubId: "admin", name: "Admin", createdAt: now },
  ]);
  await ctx.db.insert(schema.organizations).values({ id: "org", name: "Org", slug: "org", ownerId: "owner", createdAt: now, updatedAt: now });
  await ctx.db.insert(schema.orgMembers).values({ orgId: "org", userId: "admin", role: "admin", createdAt: now });
  await ctx.db.insert(schema.servers).values({ id: "s", userId: "owner", nestUsername: "owner", host: "host", publicKey: "key", privateKeyEnc: "sealed", keyFingerprint: "fp", createdAt: now });
  await ctx.db.insert(schema.projects).values({ id: "p", userId: "owner", orgId: "org", serverId: "s", slug: "p", name: "P", repoUrl: "https://github.com/a/b", runtime: "node", port: 3000, createdAt: now, updatedAt: now });
  await ctx.db.insert(schema.deployments).values({ id: "d", projectId: "p", env: "production", state: "ready", source: "manual", branch: "main", port: 3000, releaseId: "00000000-0000-4000-8000-000000000000", createdAt: now });
});
afterAll(async () => ctx.cleanup());

describe("deployment stream for an organization admin", () => {
  it("delivers the final state of a member's deployment", async () => {
    const res = await GET(new NextRequest("http://localhost/api/deployments/d/stream"), { params: Promise.resolve({ id: "d" }) });
    expect(await res.text()).toContain("event: state");
  });
});
