import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { PATCH as RENAME, DELETE as REMOVE } from "@/app/api/account/passkeys/[id]/route";
import { POST as ADD_OPTIONS } from "@/app/api/account/passkeys/options/route";
import { POST as ADD } from "@/app/api/account/passkeys/route";
import { POST as SIGN_IN_OPTIONS } from "@/app/api/auth/passkey/options/route";
import { POST as REAUTH_OPTIONS } from "@/app/api/auth/passkey/reauth/options/route";
import { POST as REAUTH } from "@/app/api/auth/passkey/reauth/verify/route";
import { POST as SIGN_IN } from "@/app/api/auth/passkey/verify/route";
import { POST as RESET } from "@/app/api/auth/password/reset/route";
import { GET as REAUTH_START } from "@/app/api/auth/reauth/route";
import { loadAccountExportInput } from "@/server/account-export-data";
import { buildAccountExport } from "@/server/account-export";
import { relyingParty } from "@/server/auth/passkey";
import { createPasswordCredential, generateRecoveryKey } from "@/server/auth/password-signin";
import { SESSION_COOKIE, createSession, isFreshAuth, upsertUser, userForSessionToken } from "@/server/auth/session";
import { resetConfigForTests } from "@/server/config";
import { schema } from "@/server/db";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";
import { virtualAuthenticator, type Forgery } from "@/server/test/passkey-authenticator";

let currentCookie = "";
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  connection: async () => undefined,
}));
vi.mock("next/headers", async (orig) => ({
  ...(await orig<typeof import("next/headers")>()),
  cookies: async () => ({ get: (name: string) => name === "egg_session" && currentCookie ? { value: currentCookie } : undefined }),
}));

// The real check, with a hook so a test can make something happen while it runs.
let whileVerifying: (() => Promise<unknown>) | undefined;
vi.mock("@simplewebauthn/server", async (orig) => {
  const actual = await orig<typeof import("@simplewebauthn/server")>();
  return {
    ...actual,
    verifyRegistrationResponse: async (...args: Parameters<typeof actual.verifyRegistrationResponse>) => {
      const result = await actual.verifyRegistrationResponse(...args);
      await whileVerifying?.();
      return result;
    },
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
  vi.stubEnv("HACKCLUB_CLIENT_ID", "client-id");
  vi.stubEnv("HACKCLUB_CLIENT_SECRET", "client-secret");
  vi.stubEnv("DEV_LOGIN", "0");
  resetConfigForTests();
  rateLimiter().clear();
  currentCookie = "";
  whileVerifying = undefined;
  await ctx.db.delete(schema.rateLimitHits);
  await ctx.db.delete(schema.users);
  await ctx.db.delete(schema.passkeyChallenges);
  await ctx.db.delete(schema.auditLog);
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

// ------------------------------------------------------------- helpers

type Route = (req: NextRequest, ctx: never) => Promise<Response>;

function call(route: Route, path: string, init: { method?: string; body?: unknown; cookie?: string; params?: object } = {}) {
  const cookies = [currentCookie ? `${SESSION_COOKIE}=${currentCookie}` : "", init.cookie ?? ""].filter(Boolean).join("; ");
  const req = new NextRequest(`http://localhost:3000${path}`, {
    method: init.method ?? "POST",
    headers: { cookie: cookies, "content-type": "application/json", origin: "http://localhost:3000" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return route(req, { params: Promise.resolve(init.params ?? {}) } as never);
}

const challengeCookie = (res: Response) => /egg_passkey=[^;]+/.exec(res.headers.get("set-cookie") ?? "")?.[0] ?? "";
const sessionToken = (res: Response) => /egg_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
const code = async (res: Response) => ((await res.json()) as { error?: { code?: string } }).error?.code;

async function person(hackClubId = "ident!sam", fresh = true) {
  const user = await upsertUser({ id: hackClubId, name: "Sam", email: `${hackClubId}@example.test`, slackId: null });
  const session = await createSession(user.id, undefined, undefined, { freshAuth: fresh });
  currentCookie = session.token;
  return { user, session };
}

async function options(route: Route, path: string) {
  const res = await call(route, path);
  expect(res.status).toBe(200);
  return { cookie: challengeCookie(res), body: await res.json() };
}

/** Add a passkey to whoever is signed in. */
async function addPasskey(name = "Laptop", authenticator = virtualAuthenticator()) {
  const asked = await options(ADD_OPTIONS, "/api/account/passkeys/options");
  const res = await call(ADD, "/api/account/passkeys", {
    cookie: asked.cookie,
    body: { name, response: authenticator.register(asked.body) },
  });
  expect(res.status).toBe(201);
  const { passkey } = (await res.json()) as { passkey: { id: string } };
  return { authenticator, id: passkey.id, registration: asked.body };
}

/** Try to sign in as a signed-out browser. */
async function signIn(authenticator: ReturnType<typeof virtualAuthenticator>, forgery: Forgery = {}) {
  const session = currentCookie;
  currentCookie = "";
  const asked = await options(SIGN_IN_OPTIONS, "/api/auth/passkey/options");
  const response = authenticator.authenticate(asked.body, forgery);
  const res = await call(SIGN_IN, "/api/auth/passkey/verify", { cookie: asked.cookie, body: { response } });
  currentCookie = session;
  return { res, asked, response };
}

async function actions() {
  return (await ctx.db.select({ action: schema.auditLog.action }).from(schema.auditLog)).map((row) => row.action);
}

// ------------------------------------------------------------- tests

describe("where passkeys work", () => {
  it.each([
    ["https://egg.example.com", { rpID: "egg.example.com", origin: "https://egg.example.com" }],
    ["https://egg.example.com:8443/", { rpID: "egg.example.com", origin: "https://egg.example.com:8443" }],
    ["http://localhost:3000", { rpID: "localhost", origin: "http://localhost:3000" }],
    ["http://egg.example.com", null],
    ["http://127.0.0.1:3000", null],
    ["https://192.0.2.4", null],
    ["https://[2001:db8::1]", null],
  ])("APP_URL %s", (url, expected) => {
    vi.stubEnv("APP_URL", url);
    resetConfigForTests();
    expect(relyingParty()).toEqual(expected);
  });
});

describe("adding a passkey", () => {
  it("needs a recent sign-in at both steps", async () => {
    const { user } = await person("ident!stale", false);
    const asked = await call(ADD_OPTIONS, "/api/account/passkeys/options");
    expect(asked.status).toBe(403);
    expect(await code(asked)).toBe("reauth_required");
    const added = await call(ADD, "/api/account/passkeys", {
      body: { name: "x", response: virtualAuthenticator().register({ challenge: "abc", user: { id: "abc" } }) },
    });
    expect(await code(added)).toBe("reauth_required");
    expect(await ctx.db.select().from(schema.passkeys).where(eq(schema.passkeys.userId, user.id))).toHaveLength(0);
  });

  it("stores the public key, asks for user verification and records it", async () => {
    const { user } = await person();
    const { registration } = await addPasskey("Laptop");
    expect(registration.rp).toMatchObject({ id: "localhost" });
    expect(registration.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
    const [row] = await ctx.db.select().from(schema.passkeys).where(eq(schema.passkeys.userId, user.id));
    expect(row).toMatchObject({ name: "Laptop", counter: 0, transports: '["internal"]', lastUsedAt: null });
    expect(await actions()).toContain("account.passkey_add");
  });

  it("offers the same signature algorithms whichever Node version runs the server", async () => {
    await person();
    const asked = await options(ADD_OPTIONS, "/api/account/passkeys/options");
    const offered = (asked.body as { pubKeyCredParams: { alg: number }[] }).pubKeyCredParams;
    // EdDSA, ES256, RS256. No post-quantum keys, which Node 22 cannot verify.
    expect(offered.map((param) => param.alg)).toEqual([-8, -7, -257]);
  });

  it.each([
    ["another origin", { origin: "https://evil.example" }],
    ["another relying party", { rpId: "evil.example" }],
    ["no user verification", { userVerified: false }],
  ])("refuses a response from %s", async (_what, forgery) => {
    await person();
    const asked = await options(ADD_OPTIONS, "/api/account/passkeys/options");
    const res = await call(ADD, "/api/account/passkeys", {
      cookie: asked.cookie,
      body: { name: "x", response: virtualAuthenticator().register(asked.body, forgery) },
    });
    expect(await code(res)).toBe("passkey_failed");
    expect(await ctx.db.select().from(schema.passkeys)).toHaveLength(0);
  });

  it("spends the challenge once, even when the first try is refused", async () => {
    await person();
    const asked = await options(ADD_OPTIONS, "/api/account/passkeys/options");
    const authenticator = virtualAuthenticator();
    const bad = await call(ADD, "/api/account/passkeys", {
      cookie: asked.cookie,
      body: { name: "x", response: authenticator.register(asked.body, { origin: "https://evil.example" }) },
    });
    expect(bad.status).toBe(400);
    const again = await call(ADD, "/api/account/passkeys", {
      cookie: asked.cookie,
      body: { name: "x", response: authenticator.register(asked.body) },
    });
    expect(await code(again)).toBe("passkey_expired");
  });

  it("does not let another session spend the challenge, or add the same credential twice", async () => {
    const { user } = await person();
    const { authenticator } = await addPasskey();
    const asked = await options(ADD_OPTIONS, "/api/account/passkeys/options");
    currentCookie = (await createSession(user.id, undefined, undefined, { freshAuth: true })).token;
    const moved = await call(ADD, "/api/account/passkeys", {
      cookie: asked.cookie,
      body: { name: "x", response: virtualAuthenticator().register(asked.body) },
    });
    expect(await code(moved)).toBe("passkey_expired");

    const second = await options(ADD_OPTIONS, "/api/account/passkeys/options");
    const duplicate = await call(ADD, "/api/account/passkeys", {
      cookie: second.cookie,
      body: { name: "x", response: authenticator.register(second.body) },
    });
    expect(duplicate.status).toBe(409);
  });
});

describe("adding a passkey while the password is reset", () => {
  it("leaves no passkey behind when the reset lands before the passkey is stored", async () => {
    const { user } = await person();
    const recoveryKey = generateRecoveryKey();
    await createPasswordCredential(user.id, "a long enough password", recoveryKey);
    const asked = await options(ADD_OPTIONS, "/api/account/passkeys/options");
    whileVerifying = async () => {
      const newPassword = "another long enough password";
      const res = await call(RESET, "/api/auth/password/reset", {
        body: { email: "ident!sam@example.test", recoveryKey, newPassword, confirmPassword: newPassword },
      });
      expect(res.status).toBe(200);
    };
    const added = await call(ADD, "/api/account/passkeys", {
      cookie: asked.cookie,
      body: { name: "Theirs", response: virtualAuthenticator().register(asked.body) },
    });
    expect(added.status).toBe(401);
    expect(await ctx.db.select().from(schema.passkeys)).toHaveLength(0);
  });
});

describe("signing in with a passkey", () => {
  it("starts a fresh session for the owner, replacing the browser's old one, and moves the counter on", async () => {
    const { user } = await person();
    const { authenticator } = await addPasskey();
    const other = await person("ident!other");
    const asked = await options(SIGN_IN_OPTIONS, "/api/auth/passkey/options");
    expect(asked.body).toMatchObject({ rpId: "localhost", userVerification: "required" });
    expect(asked.body.allowCredentials ?? []).toEqual([]);

    const res = await call(SIGN_IN, "/api/auth/passkey/verify", {
      cookie: asked.cookie,
      body: { response: authenticator.authenticate(asked.body) },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signedIn: true, next: "/projects" });
    const token = sessionToken(res)!;
    expect((await userForSessionToken(token))?.id).toBe(user.id);
    expect(await isFreshAuth(token, Date.now(), user.id)).toBe(true);
    expect(await userForSessionToken(other.session.token)).toBeNull();
    const [row] = await ctx.db.select().from(schema.passkeys);
    expect(row.counter).toBe(1);
    expect(row.lastUsedAt).toBeInstanceOf(Date);
  });

  it("accepts a synced passkey, which never counts, more than once", async () => {
    await person();
    const { authenticator } = await addPasskey("Phone", virtualAuthenticator({ synced: true }));
    expect((await signIn(authenticator)).res.status).toBe(200);
    expect((await signIn(authenticator)).res.status).toBe(200);
    expect((await ctx.db.select().from(schema.passkeys))[0]).toMatchObject({ counter: 0, backedUp: true });
  });

  it("refuses a replay, whether the challenge is spent or new", async () => {
    await person();
    const { authenticator } = await addPasskey("Phone", virtualAuthenticator({ synced: true }));
    const first = await signIn(authenticator);
    expect(first.res.status).toBe(200);
    currentCookie = "";
    const spent = await call(SIGN_IN, "/api/auth/passkey/verify", {
      cookie: first.asked.cookie,
      body: { response: first.response },
    });
    expect(await code(spent)).toBe("passkey_expired");
    const fresh = await options(SIGN_IN_OPTIONS, "/api/auth/passkey/options");
    const replayed = await call(SIGN_IN, "/api/auth/passkey/verify", {
      cookie: fresh.cookie,
      body: { response: first.response },
    });
    expect(await code(replayed)).toBe("passkey_failed");
    expect(sessionToken(replayed)).toBeUndefined();
  });

  it("refuses an expired challenge and a challenge made for another purpose", async () => {
    await person();
    const { authenticator } = await addPasskey();
    currentCookie = "";
    const asked = await options(SIGN_IN_OPTIONS, "/api/auth/passkey/options");
    await ctx.db.update(schema.passkeyChallenges).set({ expiresAt: new Date(Date.now() - 1000) });
    const late = await call(SIGN_IN, "/api/auth/passkey/verify", {
      cookie: asked.cookie,
      body: { response: authenticator.authenticate(asked.body) },
    });
    expect(await code(late)).toBe("passkey_expired");

    await person();
    const adding = await options(ADD_OPTIONS, "/api/account/passkeys/options");
    currentCookie = "";
    const crossed = await call(SIGN_IN, "/api/auth/passkey/verify", {
      cookie: adding.cookie,
      body: { response: authenticator.authenticate(adding.body) },
    });
    expect(await code(crossed)).toBe("passkey_expired");
  });

  it.each([
    ["another origin", { origin: "https://evil.example" }],
    ["another relying party", { rpId: "evil.example" }],
    ["no user verification", { userVerified: false }],
    ["another account's handle", { userHandle: Buffer.from("someone-else").toString("base64url") }],
    ["no user handle", { userHandle: null }],
  ])("refuses %s", async (_what, forgery) => {
    await person();
    const { authenticator } = await addPasskey();
    const { res } = await signIn(authenticator, forgery);
    expect(res.status).toBe(403);
    expect(sessionToken(res)).toBeUndefined();
  });

  it("refuses a counter that does not move forward, as from a copied key", async () => {
    await person();
    const { authenticator } = await addPasskey();
    expect((await signIn(authenticator, { counter: 5 })).res.status).toBe(200);
    expect((await signIn(authenticator, { counter: 5 })).res.status).toBe(403);
    expect((await signIn(authenticator, { counter: 4 })).res.status).toBe(403);
    expect((await signIn(authenticator, { counter: 6 })).res.status).toBe(200);
  });

  it("refuses an unknown credential and a signature from the wrong key", async () => {
    await person();
    const { authenticator } = await addPasskey();
    expect((await signIn(virtualAuthenticator(), { userHandle: "c29tZW9uZQ" })).res.status).toBe(403);
    currentCookie = "";
    const asked = await options(SIGN_IN_OPTIONS, "/api/auth/passkey/options");
    const real = authenticator.authenticate(asked.body);
    const forged = virtualAuthenticator().authenticate(asked.body, { userHandle: real.response.userHandle });
    const res = await call(SIGN_IN, "/api/auth/passkey/verify", {
      cookie: asked.cookie,
      body: { response: { ...forged, id: real.id, rawId: real.rawId } },
    });
    expect(res.status).toBe(403);
  });

  it("limits repeated attempts with one passkey", async () => {
    const stranger = virtualAuthenticator();
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) {
      const res = await call(SIGN_IN, "/api/auth/passkey/verify", {
        body: { response: stranger.authenticate({ challenge: "abc" }, { userHandle: "abc" }) },
      });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 20)).toEqual(Array(20).fill(400));
    expect(statuses[20]).toBe(429);
  });

  it("is not offered where passkeys cannot work", async () => {
    vi.stubEnv("APP_URL", "http://127.0.0.1:3000");
    resetConfigForTests();
    const res = await call(SIGN_IN_OPTIONS, "/api/auth/passkey/options");
    expect(res.status).toBe(404);
  });
});

describe("confirming a sign-in with a passkey", () => {
  async function confirm(authenticator: ReturnType<typeof virtualAuthenticator>, next = "/account#passkeys-heading") {
    const asked = await options(REAUTH_OPTIONS, "/api/auth/passkey/reauth/options");
    return call(REAUTH, "/api/auth/passkey/reauth/verify", {
      cookie: asked.cookie,
      body: { response: authenticator.authenticate(asked.body), next },
    });
  }

  it("marks only this session fresh and keeps the destination on this site", async () => {
    const { user } = await person();
    const { authenticator } = await addPasskey();
    const stale = await createSession(user.id);
    currentCookie = stale.token;
    const res = await confirm(authenticator, "https://evil.example/");
    expect(await res.json()).toEqual({ confirmed: true, next: "/account" });
    expect(await isFreshAuth(stale.token, Date.now(), user.id)).toBe(true);
    expect(await actions()).toContain("auth.reauth");
  });

  it("refuses another account's passkey and a challenge asked for by another session", async () => {
    await person("ident!theirs");
    const theirs = await addPasskey("Theirs");
    const { user, session } = await person("ident!mine", false);
    await ctx.db.insert(schema.passkeys).values({
      id: "mine", userId: user.id, credentialId: "bWluZQ", publicKey: "a2V5", name: "Mine", createdAt: new Date(),
    });
    const res = await confirm(theirs.authenticator);
    expect(await code(res)).toBe("passkey_failed");
    expect(await isFreshAuth(session.token, Date.now(), user.id)).toBe(false);

    const asked = await options(REAUTH_OPTIONS, "/api/auth/passkey/reauth/options");
    currentCookie = (await createSession(user.id)).token;
    const moved = await call(REAUTH, "/api/auth/passkey/reauth/verify", {
      cookie: asked.cookie,
      body: { response: theirs.authenticator.authenticate(asked.body) },
    });
    expect(await code(moved)).toBe("passkey_expired");
  });

  it("is offered first once there is a passkey, with the usual sign-in still one step away", async () => {
    await person();
    const start = (query = "") => call(REAUTH_START, `/api/auth/reauth?next=/account${query}`, { method: "GET" });
    const before = new URL((await start()).headers.get("location")!);
    expect(before.host).not.toBe("localhost:3000");
    await addPasskey();
    const after = new URL((await start()).headers.get("location")!);
    expect(after.pathname).toBe("/account/confirm");
    const direct = new URL((await start("&method=account")).headers.get("location")!);
    expect(direct.host).toBe(before.host);
  });
});

describe("managing passkeys", () => {
  const remove = (id: string) =>
    call(REMOVE, `/api/account/passkeys/${id}`, { method: "DELETE", params: { id } });
  const rename = (id: string, name: string) =>
    call(RENAME, `/api/account/passkeys/${id}`, { method: "PATCH", body: { name }, params: { id } });

  it("renames without a recent sign-in, and only the owner's", async () => {
    const owner = await person("ident!owner");
    const { id } = await addPasskey();
    await person("ident!intruder");
    expect((await rename(id, "Stolen")).status).toBe(404);
    expect((await remove(id)).status).toBe(404);
    currentCookie = (await createSession(owner.user.id)).token;
    expect((await rename(id, "  Desk key ")).status).toBe(200);
    expect((await rename(id, "   ")).status).toBe(400);
    expect((await ctx.db.select().from(schema.passkeys))[0].name).toBe("Desk key");
    expect(await actions()).toContain("account.passkey_rename");
  });

  it("removes only after a recent sign-in, and the removed passkey no longer signs in", async () => {
    const { user } = await person();
    const { id, authenticator } = await addPasskey();
    currentCookie = (await createSession(user.id)).token;
    expect(await code(await remove(id))).toBe("reauth_required");
    currentCookie = (await createSession(user.id, undefined, undefined, { freshAuth: true })).token;
    expect((await remove(id)).status).toBe(200);
    expect((await signIn(authenticator)).res.status).toBe(403);
    expect(await actions()).toContain("account.passkey_remove");
  });

  it("keeps the last passkey when it is the only way in, and lets it go once there is another", async () => {
    const { user } = await person();
    const { id } = await addPasskey();
    vi.stubEnv("HACKCLUB_CLIENT_ID", "");
    vi.stubEnv("HACKCLUB_CLIENT_SECRET", "");
    resetConfigForTests();
    expect(await code(await remove(id))).toBe("no_other_sign_in");
    await createPasswordCredential(user.id, "a long enough password", generateRecoveryKey());
    expect((await remove(id)).status).toBe(200);
  });

  it("lets a blocked account take a passkey away but not add one", async () => {
    const { user } = await person();
    const { id } = await addPasskey();
    const past = new Date(Date.now() - 1000);
    await ctx.db
      .update(schema.users)
      .set({ status: "suspended", suspendedAt: past, graceEndsAt: past })
      .where(eq(schema.users.id, user.id));
    expect(await code(await call(ADD_OPTIONS, "/api/account/passkeys/options"))).toBe("account_suspended");
    expect((await remove(id)).status).toBe(200);
  });

  it("goes into the account export without the key material", async () => {
    const { user } = await person();
    const { id, authenticator } = await addPasskey("Laptop");
    const document = buildAccountExport(await loadAccountExportInput(user.id));
    expect(document.passkeys).toEqual([
      { id, name: "Laptop", backedUp: false, createdAt: expect.any(String), lastUsedAt: null },
    ]);
    expect(JSON.stringify(document)).not.toContain(authenticator.id);
  });
});
