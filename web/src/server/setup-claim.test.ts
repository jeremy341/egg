import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetConfigForTests } from "@/server/config";
import { schema } from "@/server/db";
import { upsertUser } from "@/server/auth/session";
import { HttpError } from "@/server/http";
import { SECURITY_EVENT_TYPES } from "@/server/security-events";
import { useFreshDb } from "@/server/test/db";
import { claimInstance, setupToken } from "@/server/setup-claim";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
const ids = { a: "", b: "" };

beforeAll(async () => {
  ctx = await useFreshDb();
  ids.a = (await upsertUser({ id: "claim-a", name: "Ada", email: null, slackId: null })).id;
  ids.b = (await upsertUser({ id: "claim-b", name: "Bea", email: null, slackId: null })).id;
});

afterAll(async () => {
  await ctx.cleanup();
});

beforeEach(async () => {
  // An unclaimed instance: no environment administrator, no granted administrator.
  vi.stubEnv("SECURITY_REPORT_ADMIN_ID", "");
  vi.stubEnv("SETUP_TOKEN", "");
  resetConfigForTests();
  await ctx.db.delete(schema.auditLog);
  await ctx.db.delete(schema.instanceAdmins);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetConfigForTests();
});

const admins = () => ctx.db.select().from(schema.instanceAdmins).all();

describe("setupToken", () => {
  it("is SETUP_TOKEN when it is set", () => {
    const token = "operator-chosen-token-1234";
    vi.stubEnv("SETUP_TOKEN", token);
    resetConfigForTests();
    expect(setupToken()).toBe(token);
  });

  it("is a stable 24-character value derived from APP_SECRET when SETUP_TOKEN is unset", () => {
    const first = setupToken();
    expect(first).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(setupToken()).toBe(first);
  });

  it("changes when APP_SECRET changes", () => {
    const first = setupToken();
    vi.stubEnv("APP_SECRET", "a-different-test-secret-a-different-test-secret-99");
    resetConfigForTests();
    expect(setupToken()).not.toBe(first);
  });
});

describe("claimInstance", () => {
  it("makes the user with the right token the only administrator", async () => {
    await claimInstance(ids.a, setupToken());
    const rows = await admins();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: ids.a, grantedBy: null });
    const audit = await ctx.db.select().from(schema.auditLog);
    expect(audit).toEqual([expect.objectContaining({ userId: ids.a, action: "instance.claim" })]);
  });

  it("emits a listed event after the instance is claimed", async () => {
    vi.stubEnv("SECURITY_EVENT_WEBHOOK_URL", "https://events.example.test/hook");
    resetConfigForTests();
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      void url;
      void init;
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await claimInstance(ids.a, setupToken());

    expect(fetchMock).toHaveBeenCalledOnce();
    const event = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(event).toMatchObject({ type: "instance.claimed", userId: ids.a });
    expect(SECURITY_EVENT_TYPES).toContain(event.type);
  });

  it("refuses a wrong token with a 403 and leaves the instance unclaimed", async () => {
    await expect(claimInstance(ids.a, "not-the-token")).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
    });
    await expect(claimInstance(ids.a, "")).rejects.toBeInstanceOf(HttpError);
    expect(await admins()).toHaveLength(0);
  });

  it("refuses a second claim by another user, leaving one administrator", async () => {
    await claimInstance(ids.a, setupToken());
    await expect(claimInstance(ids.b, setupToken())).rejects.toMatchObject({ status: 403 });
    const rows = await admins();
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe(ids.a);
  });

  it("is refused when SECURITY_REPORT_ADMIN_ID is set, even with the right token", async () => {
    vi.stubEnv("SECURITY_REPORT_ADMIN_ID", ids.b);
    await expect(claimInstance(ids.a, setupToken())).rejects.toMatchObject({ status: 403 });
    expect(await admins()).toHaveLength(0);
  });

  it("lets exactly one of two concurrent claims win", async () => {
    const token = setupToken();
    const results = await Promise.allSettled([claimInstance(ids.a, token), claimInstance(ids.b, token)]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ status: 403 });
    const rows = await admins();
    expect(rows).toHaveLength(1);
    expect([ids.a, ids.b]).toContain(rows[0].userId);
  });
});
