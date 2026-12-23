import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { resetConfigForTests } from "@/server/config";
import { SESSION_COOKIE, createSession, isFreshAuth, upsertUser } from "@/server/auth/session";
import { createLocalCredential } from "@/server/auth/local-credential";
import { hashLocalPassword } from "@/server/auth/local-password";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";
import { schema } from "@/server/db";
import { POST as confirmPassword } from "@/app/api/auth/confirm-password/route";

const APP = "http://localhost:3000";
const LOCAL_OWNER_PASSWORD = "correct local owner password";
let ctx: Awaited<ReturnType<typeof useFreshDb>>;

beforeAll(async () => {
  ctx = await useFreshDb();
});
afterAll(async () => {
  await ctx.cleanup();
});
beforeEach(async () => {
  vi.stubEnv("APP_URL", APP);
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("LOCAL_MODE", "1");
  vi.stubEnv("LOCAL_MODE_SECRET", "test-local-mode-secret-test-local-mode-secret");
  resetConfigForTests();
  rateLimiter().clear();
  await ctx.db.delete(schema.rateLimitHits);
  await ctx.db.delete(schema.localAuthCredentials);
  await ctx.db.delete(schema.sessions);
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

async function localOwnerSession() {
  const user = await upsertUser({ id: "local:owner", name: "Owner", email: null, slackId: null });
  const inserted = await createLocalCredential(await hashLocalPassword(LOCAL_OWNER_PASSWORD));
  if (!inserted) throw new Error("Could not create the local owner's password credential for the test.");
  const { token } = await createSession(user.id);
  return { user, token };
}

function submit(token: string, password: string) {
  return confirmPassword(
    new NextRequest(`${APP}/api/auth/confirm-password`, {
      method: "POST",
      headers: {
        cookie: `${SESSION_COOKIE}=${token}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ password, next: "/projects" }).toString(),
    }),
    undefined
  );
}

function errorOf(res: Response) {
  return new URL(res.headers.get("location")!).searchParams.get("error");
}

describe("confirm-password with the local owner credential", () => {
  it("rejects a wrong local password without freshening the session", async () => {
    const { user, token } = await localOwnerSession();

    const res = await submit(token, "wrong local owner password");

    expect(res.status).toBe(303);
    expect(errorOf(res)).toBe("password_invalid");
    expect(await isFreshAuth(token, Date.now(), user.id)).toBe(false);
  });

  it("freshens only the session that supplied the correct local password", async () => {
    const { user, token } = await localOwnerSession();
    const otherSession = await createSession(user.id);

    const res = await submit(token, LOCAL_OWNER_PASSWORD);

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`${APP}/projects`);
    expect(await isFreshAuth(token, Date.now(), user.id)).toBe(true);
    expect(await isFreshAuth(otherSession.token, Date.now(), user.id)).toBe(false);
  });

  it("does not freshen another user's session with the local owner's password", async () => {
    await localOwnerSession();
    for (const identity of ["ident!other", "local:other"]) {
      const otherUser = await upsertUser({ id: identity, name: "Other", email: null, slackId: null });
      const { token } = await createSession(otherUser.id);

      const res = await submit(token, LOCAL_OWNER_PASSWORD);

      expect(errorOf(res)).toBe("password_invalid");
      expect(await isFreshAuth(token, Date.now(), otherUser.id)).toBe(false);
    }
  });

  it("rate-limits repeated wrong passwords in the sign-in bucket", async () => {
    const { user, token } = await localOwnerSession();

    for (let attempt = 0; attempt < 20; attempt++) {
      const res = await submit(token, "wrong local owner password");
      expect(errorOf(res)).toBe("password_invalid");
    }
    const limited = await submit(token, "wrong local owner password");

    expect(limited.status).toBe(303);
    expect(errorOf(limited)).toBe("rate_limited");
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await isFreshAuth(token, Date.now(), user.id)).toBe(false);
  }, 30_000);
});
