import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";

vi.mock("@/server/http", async (original) => ({
  ...(await original<typeof import("@/server/http")>()),
  authed: vi.fn(),
}));

import { authed } from "@/server/http";
import { DELETE } from "@/app/api/account/route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
beforeAll(async () => {
  ctx = await useFreshDb();
  vi.mocked(authed).mockResolvedValue(await upsertUser({ id: "account-route", name: "Route", email: null, slackId: null }));
});
afterAll(async () => { await ctx.cleanup(); });

describe("DELETE /api/account", () => {
  it.each(["null", "[]", '"Route"', "not json"])("answers 400 and keeps the account for the body %s", async (body) => {
    const res = await DELETE(new NextRequest("http://localhost:3000/api/account", { method: "DELETE", body }), undefined);
    expect(res.status).toBe(400);
    expect(await ctx.db.select().from(schema.users)).toHaveLength(1);
  });
});
