import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DELETE as revokeRoute, POST as grantRoute } from "@/app/api/admin/admins/route";
import { PUT as administratorRoute } from "@/app/api/admin/users/[id]/administrator/route";
import { POST as unbanRoute } from "@/app/api/admin/users/[id]/unban/route";
import { getCurrentUser } from "@/server/auth/current";
import { createSession, upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";

vi.mock("@/server/auth/current", () => ({ getCurrentUser: vi.fn(), requireUser: vi.fn() }));

/** Each change succeeds with a fresh sign-in, so the 403 can only come from the stale one. */

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let stale: string;
let fresh: string;
let target: string;
const EMAIL = "target@example.com";

beforeAll(async () => {
  ctx = await useFreshDb();
  const admin = await upsertUser({ id: "ss-admin", name: "Admin", email: null, slackId: null });
  target = (await upsertUser({ id: "ss-target", name: "Target", email: EMAIL, slackId: null, emailVerified: true })).id;
  await ctx.db.insert(schema.instanceAdmins).values({ userId: admin.id, grantedBy: admin.id, grantedAt: new Date() });
  stale = (await createSession(admin.id)).token;
  fresh = (await createSession(admin.id, null, undefined, { freshAuth: true })).token;
  vi.mocked(getCurrentUser).mockResolvedValue(admin);
});
afterAll(async () => {
  await ctx.cleanup();
});

const request = (method: string, session: string, body: unknown) =>
  new NextRequest("http://localhost:3000/api/admin", {
    method,
    headers: { "content-type": "application/json", cookie: `egg_session=${session}` },
    body: JSON.stringify(body),
  });
const params = () => ({ params: Promise.resolve({ id: target }) });
const isAdmin = async () => (await ctx.db.select().from(schema.instanceAdmins)).some((row) => row.userId === target);

async function expectReauth(res: Response) {
  expect(res.status).toBe(403);
  expect((await res.json()).error.code).toBe("reauth_required");
}

describe("administration with a sign-in that is no longer fresh", () => {
  it("cannot grant or remove an administrator by /api/admin/admins", async () => {
    rateLimiter().clear();
    await expectReauth(await grantRoute(request("POST", stale, { email: EMAIL }), undefined));
    expect(await isAdmin()).toBe(false);
    expect((await grantRoute(request("POST", fresh, { email: EMAIL }), undefined)).status).toBe(201);

    await expectReauth(await revokeRoute(request("DELETE", stale, { userId: target }), undefined));
    expect(await isAdmin()).toBe(true);
    expect((await revokeRoute(request("DELETE", fresh, { userId: target }), undefined)).status).toBe(200);
  });

  it("cannot change a user's administrator flag", async () => {
    rateLimiter().clear();
    await expectReauth(await administratorRoute(request("PUT", stale, { administrator: true }), params()));
    expect(await isAdmin()).toBe(false);
    expect((await administratorRoute(request("PUT", fresh, { administrator: true }), params())).status).toBe(200);
    await administratorRoute(request("PUT", fresh, { administrator: false }), params());
  });

  it("cannot lift a ban", async () => {
    rateLimiter().clear();
    const reason = { reason: "Appeal accepted after review" };
    await ctx.db.update(schema.users).set({ status: "suspended", suspendedAt: new Date() });
    await expectReauth(await unbanRoute(request("POST", stale, reason), params()));
    expect((await unbanRoute(request("POST", fresh, reason), params())).status).toBe(200);
  });
});
