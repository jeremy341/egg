import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";

vi.mock("@/server/auth/current", () => ({ getCurrentUser: vi.fn(), requireUser: vi.fn() }));

import { getCurrentUser } from "@/server/auth/current";
import { GET, PUT } from "@/app/api/account/notification-emails/route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
const t0 = new Date("2026-12-01T12:00:00Z");
const ORIGIN = "http://localhost:3000";
const req = (method: string, body?: unknown) =>
  new NextRequest(`${ORIGIN}/api/account/notification-emails`, {
    method,
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const as = (id: string | null) => vi.mocked(getCurrentUser).mockResolvedValue((id ? { id } : null) as never);

beforeAll(async () => {
  ctx = await useFreshDb();
  await ctx.db.insert(schema.users).values(["a", "b"].map((id) => ({ id, hackClubId: id, name: id, email: null, createdAt: t0 })));
});
afterAll(async () => ctx.cleanup());

describe("event email routes", () => {
  it("refuse the signed out", async () => {
    as(null);
    expect((await GET(req("GET"), undefined)).status).toBe(401);
    expect((await PUT(req("PUT", { alerts: true }), undefined)).status).toBe(401);
  });

  it("change only the caller's own choices and refuse unknown ones", async () => {
    as("a");
    await expect((await PUT(req("PUT", { alerts: true }), undefined)).json()).resolves.toEqual({ alerts: true, deployments: false });
    expect((await PUT(req("PUT", { security: false }), undefined)).status).toBe(400);
    as("b");
    await expect((await GET(req("GET"), undefined)).json()).resolves.toEqual({ alerts: false, deployments: false });
  });
});
