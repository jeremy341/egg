import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { resetConfigForTests } from "@/server/config";
import { createSession, upsertUser } from "@/server/auth/session";
import { isInstanceAdmin } from "@/server/admin-identity";
import { rateLimiter } from "@/server/rate-limit";
import { schema } from "@/server/db";
import { setupToken } from "@/server/setup-claim";
import { useFreshDb } from "@/server/test/db";
import { POST } from "@/app/api/setup/claim/route";

let currentCookie = "";
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  connection: async () => undefined,
}));
vi.mock("next/headers", async (orig) => ({
  ...(await orig<typeof import("next/headers")>()),
  cookies: async () => ({ get: (name: string) => (name === "egg_session" && currentCookie ? { value: currentCookie } : undefined) }),
}));

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
const ids = { owner: "", stranger: "" };
beforeAll(async () => {
  ctx = await useFreshDb();
  ids.owner = (await upsertUser({ id: "claim-owner", name: "Owner", email: null, slackId: null })).id;
  ids.stranger = (await upsertUser({ id: "claim-stranger", name: "Stranger", email: null, slackId: null })).id;
});
afterAll(async () => {
  await ctx.cleanup();
});

beforeEach(async () => {
  vi.stubEnv("APP_URL", "http://localhost:3000");
  vi.stubEnv("SECURITY_REPORT_ADMIN_ID", "");
  vi.stubEnv("SETUP_TOKEN", "");
  resetConfigForTests();
  rateLimiter().clear();
  await ctx.db.delete(schema.rateLimitHits);
  currentCookie = "";
  await ctx.db.delete(schema.auditLog);
  await ctx.db.delete(schema.instanceAdmins);
  await ctx.db.delete(schema.sessions);
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

async function signedInAs(userId: string) {
  currentCookie = (await createSession(userId)).token;
}

const claim = (body: unknown) =>
  POST(
    new NextRequest("http://localhost:3000/api/setup/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    undefined
  );

describe("POST /api/setup/claim", () => {
  it("needs a signed-in user", async () => {
    const res = await claim({ token: setupToken() });
    expect(res.status).toBe(401);
    expect(await isInstanceAdmin(ids.owner)).toBe(false);
  });

  it("refuses a wrong token with 403 and makes no one an administrator", async () => {
    await signedInAs(ids.owner);
    const res = await claim({ token: "wrong-token-value" });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("forbidden");
    expect(await isInstanceAdmin(ids.owner)).toBe(false);
  });

  it("requires a token field", async () => {
    await signedInAs(ids.owner);
    const res = await claim({});
    expect(res.status).toBe(400);
    expect(await isInstanceAdmin(ids.owner)).toBe(false);
  });

  it("makes the signed-in user the administrator with the right token", async () => {
    await signedInAs(ids.owner);
    const res = await claim({ token: setupToken() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ claimed: true });
    expect(await isInstanceAdmin(ids.owner)).toBe(true);
  });

  it("refuses a second claim by someone else once claimed", async () => {
    await signedInAs(ids.owner);
    expect((await claim({ token: setupToken() })).status).toBe(200);
    await signedInAs(ids.stranger);
    const res = await claim({ token: setupToken() });
    expect(res.status).toBe(403);
    expect(await isInstanceAdmin(ids.stranger)).toBe(false);
  });
});
