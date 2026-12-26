import { getDb } from "@/server/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { resetConfigForTests } from "@/server/config";
import { sessionCookieName } from "@/server/auth/session-cookie";
import { createSession, isFreshAuth, upsertUser, userForSessionToken } from "@/server/auth/session";
import { localCredential } from "@/server/auth/local-credential";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";
import { plantGrant } from "@/server/test/oauth-grant";
import { createApiToken, principalFor } from "@/server/api-tokens";
import { principalForOAuthToken } from "@/server/oauth";
import { schema } from "@/server/db";
import { GET as reauth } from "@/app/api/auth/reauth/route";
import { POST as local } from "@/app/api/auth/local/route";

// `connection()` only works inside a real request; here it is a no-op.
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  connection: async () => undefined,
}));

// The real functions, with `localCredential` wrapped so a test can change what
// the post-hoc re-read sees, to stand in for a change landing mid-sign-in.
vi.mock("@/server/auth/local-credential", async (orig) => {
  const actual = await orig<typeof import("@/server/auth/local-credential")>();
  return {
    ...actual,
    localCredential: vi.fn(actual.localCredential),
  };
});

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
beforeAll(async () => {
  ctx = await useFreshDb();
});
afterAll(async () => {
  await ctx.cleanup();
});
beforeEach(async () => {
  rateLimiter().clear();
  await ctx.db.delete(schema.rateLimitHits);
  await ctx.db.delete(schema.localAuthCredentials);
  await ctx.db.delete(schema.sessions);
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

function env(vars: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(vars)) vi.stubEnv(k, v as string);
  resetConfigForTests();
}
const LOCAL_SECRET = "test-local-mode-secret-test-local-mode-secret";
const PASSWORD = "correct local owner password";
const post = (
  url = "http://localhost:3000/api/auth/local",
  headers: Record<string, string> = {},
  fields: Record<string, string> = { flow: "login", password: PASSWORD }
) =>
  local(
    new NextRequest(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(fields).toString(),
    }),
    undefined
  );
const cookie = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith(`${sessionCookieName()}=`)) ?? "";

describe("local sign-in", () => {
  it("is a 404 and sets no session while LOCAL_MODE is off, even in production", async () => {
    env({ NODE_ENV: "production", LOCAL_MODE: undefined });
    const res = await post();
    expect(res.status).toBe(404);
    expect(cookie(res)).toBe("");
  });

  it("is not unlocked by the development switch", async () => {
    env({ NODE_ENV: "development", DEV_LOGIN: "1", LOCAL_MODE: undefined });
    expect((await post()).status).toBe(404);
  });

  it("signs in the owner in a production build when LOCAL_MODE is on", async () => {
    env({ NODE_ENV: "production", LOCAL_MODE: "1", APP_URL: "http://localhost:3000" });
    const res = await post(undefined, {}, {
      flow: "setup",
      recoveryKey: LOCAL_SECRET,
      newPassword: PASSWORD,
      confirmPassword: PASSWORD,
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("http://localhost:3000/projects");
    const token = decodeURIComponent(cookie(res).split(";")[0].split("=").slice(1).join("="));
    expect((await userForSessionToken(token))?.hackClubId).toBe("local:owner");
    const stored = await ctx.db.select().from(schema.localAuthCredentials).get();
    expect(stored?.passwordHash).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(stored?.passwordHash).not.toContain(PASSWORD);
  });

  it("rejects a wrong local password even if the Host claims loopback", async () => {
    env({ LOCAL_MODE: "1" });
    await post(undefined, {}, {
      flow: "setup",
      recoveryKey: LOCAL_SECRET,
      newPassword: PASSWORD,
      confirmPassword: PASSWORD,
    });
    const res = await post("http://192.168.1.20:3000/api/auth/local", { host: "localhost:3000" }, { flow: "login", password: "wrong password" });
    expect(res.headers.get("location")).toContain("error=local_password");
    expect(cookie(res)).toBe("");
  });

  it("allows that host with the explicit override", async () => {
    env({ LOCAL_MODE: "1", LOCAL_MODE_ALLOW_REMOTE: "1", APP_URL: "https://egg.example.com" });
    const res = await post("https://egg.example.com/api/auth/local", { host: "egg.example.com" }, {
      flow: "setup",
      recoveryKey: LOCAL_SECRET,
      newPassword: PASSWORD,
      confirmPassword: PASSWORD,
    });
    expect(res.status).toBe(303);
  });

  it("requires the recovery key to enroll the first password", async () => {
    env({ LOCAL_MODE: "1" });
    const res = await post(undefined, {}, {
      flow: "setup",
      recoveryKey: "wrong recovery key",
      newPassword: PASSWORD,
      confirmPassword: PASSWORD,
    });
    expect(res.headers.get("location")).toContain("error=local_recovery");
    expect(cookie(res)).toBe("");
  });

  it("resets a lost password with the recovery key and invalidates old sessions", async () => {
    env({ LOCAL_MODE: "1" });
    const initial = await post(undefined, {}, {
      flow: "setup",
      recoveryKey: LOCAL_SECRET,
      newPassword: PASSWORD,
      confirmPassword: PASSWORD,
    });
    const oldToken = decodeURIComponent(cookie(initial).split(";")[0].split("=").slice(1).join("="));
    const owner = await userForSessionToken(oldToken);
    const db = await getDb();
    await db.insert(schema.passkeys).values({ id: "planted", userId: owner!.id, credentialId: "planted", publicKey: "key", name: "Planted", createdAt: new Date() });
    const token = await createApiToken(owner!.id, { name: "Planted", scopes: ["env:write"] });
    const grant = await plantGrant(owner!.id);
    const updated = await post(undefined, {}, {
      flow: "reset",
      recoveryKey: LOCAL_SECRET,
      newPassword: "new and different owner password",
      confirmPassword: "new and different owner password",
    });
    expect(updated.status).toBe(303);
    expect(await userForSessionToken(oldToken)).toBeNull();
    expect(await db.select().from(schema.passkeys).all()).toEqual([]);
    expect(await principalFor(token.secret)).toBeNull();
    expect(await principalForOAuthToken(grant.access_token)).toBeNull();
    const loggedIn = await post(undefined, {}, { flow: "login", password: "new and different owner password" });
    expect(loggedIn.status).toBe(303);
  });

  it("keeps the browser's session when the local password changes mid-sign-in", async () => {
    env({ LOCAL_MODE: "1" });
    await post(undefined, {}, {
      flow: "setup",
      recoveryKey: LOCAL_SECRET,
      newPassword: PASSWORD,
      confirmPassword: PASSWORD,
    });
    const initial = await post();
    const existing = decodeURIComponent(cookie(initial).split(";")[0].split("=").slice(1).join("="));
    expect((await userForSessionToken(existing))?.hackClubId).toBe("local:owner");
    const row = await ctx.db.select().from(schema.localAuthCredentials).get();
    // A concurrent reset lands between the password check and the re-read.
    vi.mocked(localCredential)
      .mockImplementationOnce(async () => row!)
      .mockImplementationOnce(async () => ({ ...row!, passwordHash: "scrypt$32768$8$1$different$different$" }));
    const res = await post(undefined, { cookie: `${sessionCookieName()}=${existing}` }, { flow: "login", password: PASSWORD });
    expect(res.headers.get("location")).toContain("error=local_password");
    expect(cookie(res)).toBe("");
    expect((await userForSessionToken(existing))?.hackClubId).toBe("local:owner");
  });

  it("uses a shared rate-limit bucket when no trusted client IP is available", async () => {
    env({ LOCAL_MODE: "1" });
    for (let i = 0; i < 20; i++) rateLimiter().check("signIn:local-mode:unknown-client", 20, 60_000);
    const res = await post();
    expect(res.status).toBe(429);
  });

  it("refuses a cross-site post", async () => {
    env({ LOCAL_MODE: "1" });
    const res = await post(undefined, { origin: "https://evil.example" });
    expect(res.status).toBe(403);
  });
});

describe("confirming again in local mode", () => {
  async function confirm(hackClubId = "local:owner") {
    const user = await upsertUser({ id: hackClubId, name: "Owner", email: null, slackId: null });
    const { token } = await createSession(user.id);
    const app = process.env.APP_URL ?? "http://localhost:3000";
    const res = await reauth(
      new NextRequest(`${app}/api/auth/reauth?next=/projects`, {
        headers: { cookie: `${sessionCookieName()}=${token}` },
      })
    );
    return { res, token };
  }

  it("requires the local password even when LOCAL_MODE allows remote access", async () => {
    env({ NODE_ENV: "production", LOCAL_MODE: "1", LOCAL_MODE_ALLOW_REMOTE: "1", APP_URL: "https://egg.example.com" });
    const { res, token } = await confirm();
    const location = new URL(res.headers.get("location")!);
    expect(location.origin).toBe("https://egg.example.com");
    expect(location.pathname).toBe("/account/confirm");
    expect(location.searchParams.get("next")).toBe("/projects");
    expect(await isFreshAuth(token)).toBe(false);
  });

  it("routes an existing local owner through password confirmation if local mode is later disabled", async () => {
    env({ NODE_ENV: "production", LOCAL_MODE: undefined, DEV_LOGIN: "0" });
    const { res } = await confirm();
    expect(new URL(res.headers.get("location")!).pathname).toBe("/account/confirm");
  });

  it("keeps the development sign-in confirmation skip outside production", async () => {
    env({
      NODE_ENV: "development",
      LOCAL_MODE: undefined,
      DEV_LOGIN: "1",
      HACKCLUB_CLIENT_ID: undefined,
      HACKCLUB_CLIENT_SECRET: undefined,
    });
    const { res, token } = await confirm("dev:reauth");
    expect(res.headers.get("location")).toBe("http://localhost:3000/projects");
    expect(await isFreshAuth(token)).toBe(true);
  });
});
