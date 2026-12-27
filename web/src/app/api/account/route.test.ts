import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createSession, upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";

vi.mock("@/server/http", async (original) => ({
  ...(await original<typeof import("@/server/http")>()),
  authed: vi.fn(),
}));

import { authed } from "@/server/http";
import { DELETE } from "@/app/api/account/route";
import { POST as startCleanup } from "@/app/api/account/cleanup/route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let token: string;
beforeAll(async () => {
  ctx = await useFreshDb();
  const user = await upsertUser({ id: "account-route", name: "Route", email: null, slackId: null });
  token = (await createSession(user.id, null, undefined, { freshAuth: true })).token;
  vi.mocked(authed).mockResolvedValue(user);
});
afterAll(async () => { await ctx.cleanup(); });

const request = (body: string, session: string) =>
  new NextRequest("http://localhost:3000/api/account", { method: "DELETE", body, headers: { cookie: `egg_session=${session}` } });

describe("DELETE /api/account", () => {
  it("keeps the account when the sign-in is not fresh", async () => {
    const [{ id }] = await ctx.db.select().from(schema.users);
    const stale = (await createSession(id)).token;
    const res = await DELETE(request(JSON.stringify({ confirm: "Route" }), stale), undefined);
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("reauth_required");
    expect(await ctx.db.select().from(schema.users)).toHaveLength(1);
  });

  it.each(["null", "[]", '"Route"', "not json"])("answers 400 and keeps the account for the body %s", async (body) => {
    const res = await DELETE(request(body, token), undefined);
    expect(res.status).toBe(400);
    expect(await ctx.db.select().from(schema.users)).toHaveLength(1);
  });
});

describe("POST /api/account/cleanup", () => {
  it("schedules nothing when the sign-in is not fresh", async () => {
    const [{ id }] = await ctx.db.select().from(schema.users);
    const stale = (await createSession(id)).token;
    const res = await startCleanup(new NextRequest("http://localhost:3000/api/account/cleanup", {
      method: "POST", body: JSON.stringify({ confirm: "Route" }),
      headers: { "content-type": "application/json", cookie: `egg_session=${stale}` },
    }), undefined);
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("reauth_required");
    expect(await ctx.db.select().from(schema.cleanupJobs)).toHaveLength(0);
  });
});
