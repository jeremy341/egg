import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as authorizeGet, POST as authorizePost } from "@/app/api/oauth/authorize/route";
import { POST as postRevoke } from "@/app/api/oauth/revoke/route";
import { createApiToken, principalFor } from "@/server/api-tokens";
import { decideAuthorization, registerClient as registerPublicClient } from "@/server/auth/oauth-server";
import { POST as postToken } from "@/app/api/oauth/token/route";
import { GET as serverMetadata } from "@/app/.well-known/oauth-authorization-server/route";
import { GET as protectedResourceMetadataGet } from "@/app/.well-known/oauth-protected-resource/route";
import { authenticate, v1Route } from "@/server/api-v1-http";
import { getCurrentUser } from "@/server/auth/current";
import { SESSION_COOKIE, createSession, deleteSession, upsertUser } from "@/server/auth/session";
import { randomToken } from "@/server/crypto";
import { schema } from "@/server/db";
import {
  ACCESS_TOKEN_PREFIX,
  CODE_TTL_MS,
  TOKEN_EXPIRES_IN,
  TOKEN_TTL_MS,
  createGrant,
  exchangeCode,
  hashToken,
  pkceChallenge,
  principalForOAuthToken,
  protectedResourceMetadata,
  registerClient,
  revokeToken,
} from "@/server/oauth";
import { createProject } from "@/server/projects";
import { rateLimiter } from "@/server/rate-limit";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

/**
 * End-to-end OAuth contract test against a real SQLite database.
 *
 * Dependencies (all owned by other agents): `@/server/oauth`, the authorize,
 * register, token and revoke route handlers, the consent page, the discovery
 * document, and the v1 dispatcher's OAuth support. The register handler is
 * imported dynamically so a broken route reports its own failure instead of
 * taking down the rest of the file.
 *
 * Nothing here mocks the database, the OAuth service or the dispatcher: only
 * the browser identity is replaced, the same way the other route tests do.
 */
vi.mock("@/server/auth/current", () => ({ getCurrentUser: vi.fn() }));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: async () => undefined,
}));

const APP = "http://localhost:3000";
const REDIRECT_URI = "https://cli.example.com/oauth/callback";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let user: Awaited<ReturnType<typeof upsertUser>>;
let projectId: string;
let cookie: string;

/** A PKCE verifier that satisfies the RFC 7636 alphabet and length bounds. */
const verifier = () => randomToken(48);

type NextRequestInit = NonNullable<ConstructorParameters<typeof NextRequest>[1]>;

const apiRequest = (token: string, path: string, init: NextRequestInit = {}) =>
  new NextRequest(`${APP}/api/v1${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });

/** Call one v1 endpoint exactly as its HTTP route does, with route params. */
const callV1 = (
  id: string,
  path: string,
  token: string,
  params: Record<string, string> = {},
  init: NextRequestInit = {}
) => v1Route(id)(apiRequest(token, path, init), { params: Promise.resolve(params) });

const failure = async (p: Promise<unknown>) => (await p.then(() => null, (e: unknown) => e)) as Error | null;

beforeAll(async () => {
  ctx = await useFreshDb();
  user = await upsertUser({ id: "oauth-1", name: "Sam", email: "sam@example.com", slackId: null });
  cookie = `${SESSION_COOKIE}=${(await createSession(user.id)).token}`;
  const server = await createServer(user.id, "oauth-api");
  projectId = (
    await createProject(user.id, {
      name: "App",
      slug: "app",
      serverId: server.id,
      repoUrl: "https://github.com/sam/app.git",
      runtime: "node",
      port: 3000,
    })
  ).id;
});

afterAll(async () => ctx.cleanup());

beforeEach(() => {
  rateLimiter().clear();
  vi.mocked(getCurrentUser).mockResolvedValue({ ...user, hackClubId: "oauth-1" });
});

describe("OAuth contract", () => {
  it("publishes the authorization-server metadata with S256 and all three scopes", async () => {
    const res = serverMetadata(new NextRequest(`${APP}/.well-known/oauth-authorization-server`));
    expect(res.status).toBe(200);
    const meta = (await res.json()) as Record<string, unknown>;
    expect(meta.issuer).toBe(APP);
    expect(meta.authorization_endpoint).toBe(`${APP}/api/oauth/authorize`);
    expect(meta.token_endpoint).toBe(`${APP}/api/oauth/token`);
    expect(meta.revocation_endpoint).toBe(`${APP}/api/oauth/revoke`);
    expect(meta.registration_endpoint).toBe(`${APP}/api/oauth/register`);
    expect(meta.code_challenge_methods_supported).toContain("S256");
    expect(meta.scopes_supported).toEqual(
      expect.arrayContaining(["mcp:read", "mcp:deploy", "mcp:exec", "projects:read"])
    );
    expect(meta.grant_types_supported).toEqual(expect.arrayContaining(["authorization_code", "refresh_token"]));
    expect(meta.token_endpoint_auth_methods_supported).toEqual(
      expect.arrayContaining(["none", "client_secret_post"])
    );
  });

  it(
    "registers a client, grants consent, exchanges a PKCE code, reads through v1, " +
      "refuses a deploy with mcp:read, and revokes the token",
    { timeout: 20_000 },
    async () => {
      // 1. Register the client; only the digest of its secret reaches the database.
      const { clientId, clientSecret } = await registerClient({
        userId: user.id,
        name: "Example CLI",
        redirectUris: [REDIRECT_URI],
        scopes: ["mcp:read", "mcp:deploy"],
      });
      expect(clientId).toMatch(/^eggcli_/);
      const clientRow = await ctx.db
        .select()
        .from(schema.oauthClients)
        .where(eq(schema.oauthClients.clientId, clientId))
        .get();
      expect(clientRow).toBeDefined();
      expect(clientRow!.userId).toBe(user.id);
      expect(clientRow!.clientSecretHash).toBe(hashToken(clientSecret));
      expect(JSON.parse(clientRow!.redirectUris)).toEqual([REDIRECT_URI]);

      // 2. Build the authorize URL from the registered client and a fresh S256 challenge.
      const codeVerifier = verifier();
      const challenge = pkceChallenge(codeVerifier);
      expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const state = "client-state-42";
      const authorize = new URL("/api/oauth/authorize", APP);
      authorize.searchParams.set("response_type", "code");
      authorize.searchParams.set("client_id", clientId);
      authorize.searchParams.set("redirect_uri", REDIRECT_URI);
      authorize.searchParams.set("scope", "mcp:read");
      authorize.searchParams.set("state", state);
      authorize.searchParams.set("code_challenge", challenge);
      authorize.searchParams.set("code_challenge_method", "S256");

      // 3. A signed-in visitor is sent to consent, which shows the client, its host,
      //    the exact redirect URI and every requested scope.
      const authorizeRes = await authorizeGet(new NextRequest(authorize.toString()));
      expect(authorizeRes.status).toBe(303);
      const consent = new URL(authorizeRes.headers.get("location")!);
      expect(consent.pathname).toBe("/oauth/consent");
      for (const [key, value] of authorize.searchParams) {
        expect(consent.searchParams.get(key)).toBe(value);
      }
      // 4. Consent approval creates a single-use, 10-minute code.
      const form = new URLSearchParams(consent.searchParams);
      form.set("decision", "approve");
      const grantRes = await authorizePost(
        new NextRequest(`${APP}/api/oauth/authorize`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", cookie },
          body: form.toString(),
        }),
        undefined
      );
      expect(grantRes.status).toBe(303);
      const redirected = new URL(grantRes.headers.get("location")!);
      expect(`${redirected.origin}${redirected.pathname}`).toBe(REDIRECT_URI);
      expect(redirected.searchParams.get("state")).toBe(state);
      const code = redirected.searchParams.get("code");
      expect(code).toBeTruthy();
      const grant = await ctx.db
        .select()
        .from(schema.oauthGrants)
        .where(eq(schema.oauthGrants.codeHash, hashToken(code!)))
        .get();
      expect(grant).toBeDefined();
      expect(grant!.userId).toBe(user.id);
      expect(grant!.usedAt).toBeNull();
      expect(grant!.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + CODE_TTL_MS);

      // 5. Exchange the code with the matching PKCE verifier for a one-day token.
      const token = await exchangeCode({
        code: code!,
        clientId,
        clientSecret,
        redirectUri: REDIRECT_URI,
        codeVerifier,
      });
      expect(token.access_token.startsWith(ACCESS_TOKEN_PREFIX)).toBe(true);
      expect(token.token_type).toBe("Bearer");
      expect(token.expires_in).toBe(TOKEN_EXPIRES_IN);
      expect(token.scope).toBe("mcp:read");
      const tokenRow = await ctx.db
        .select()
        .from(schema.oauthTokens)
        .where(eq(schema.oauthTokens.tokenHash, hashToken(token.access_token)))
        .get();
      expect(tokenRow).toBeDefined();
      expect(tokenRow!.userId).toBe(user.id);
      expect(tokenRow!.clientId).toBe(clientId);
      expect(JSON.parse(tokenRow!.scopes)).toEqual(["mcp:read"]);
      expect(tokenRow!.expiresAt.getTime() - Date.now()).toBeGreaterThan(TOKEN_TTL_MS - 60_000);
      expect(await principalForOAuthToken(token.access_token)).toMatchObject({
        userId: user.id,
        tokenId: tokenRow!.id,
        clientId,
        scopes: ["mcp:read"],
      });

      // A code is single-use: the same exchange cannot mint a second token.
      expect(
        await failure(
          exchangeCode({ code: code!, clientId, redirectUri: REDIRECT_URI, codeVerifier })
        )
      ).toBeInstanceOf(Error);

      // 6. The read-only OAuth token works through the real v1 HTTP dispatcher.
      const read = await callV1("list_projects", "/projects", token.access_token);
      expect(read.status).toBe(200);
      expect((await read.json()).projects).toEqual(expect.any(Array));
      expect((await authenticate(apiRequest(token.access_token, "/projects"))).userId).toBe(user.id);

      // 7. mcp:read never maps to a write scope: the deploy is refused and nothing runs.
      const deploy = await callV1(
        "deploy_branch",
        `/projects/${projectId}/deployments`,
        token.access_token,
        { projectId },
        { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }
      );
      expect(deploy.status).toBe(403);
      expect((await deploy.json()).error.code).toBe("forbidden");
      const deployments = await ctx.db
        .select()
        .from(schema.deployments)
        .where(eq(schema.deployments.projectId, projectId));
      expect(deployments).toHaveLength(0);

      // 8. Revocation removes the stored token, and the next v1 call is rejected.
      expect(await revokeToken(token.access_token)).toBe(true);
      expect(
        await ctx.db
          .select()
          .from(schema.oauthTokens)
          .where(eq(schema.oauthTokens.tokenHash, hashToken(token.access_token)))
          .get()
      ).toBeUndefined();
      expect(await principalForOAuthToken(token.access_token)).toBeNull();
      const rejected = await callV1("list_projects", "/projects", token.access_token);
      expect(rejected.status).toBe(401);
    }
  );
});

describe("OAuth HTTP endpoints", () => {
  it("routes public API-token clients through a separate consent URL and token exchange", async () => {
    const mod = await import("@/app/api/oauth/register/route");
    const registered = await mod.POST(
      new NextRequest(`${APP}/api/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Public CLI",
          redirect_uris: [REDIRECT_URI],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code"],
          response_types: ["code"],
        }),
      }),
      undefined
    );
    expect(registered.status).toBe(201);
    const publicClient = (await registered.json()) as { client_id: string };

    const codeVerifier = verifier();
    const authorize = new URL("/api/oauth/authorize", APP);
    for (const [key, value] of Object.entries({
      response_type: "code",
      client_id: publicClient.client_id,
      redirect_uri: REDIRECT_URI,
      scope: "projects:read",
      state: "public-state",
      code_challenge: pkceChallenge(codeVerifier),
      code_challenge_method: "S256",
    })) authorize.searchParams.set(key, value);

    const authorized = await authorizeGet(new NextRequest(authorize.toString()));
    expect(authorized.status).toBe(303);
    const consent = new URL(authorized.headers.get("location")!);
    expect(consent.pathname).toBe("/oauth/public-consent");

    const answer = new URLSearchParams({
      request: consent.searchParams.get("request")!,
      decision: "approve",
      scopes: "projects:read",
    });
    const granted = await authorizePost(
      new NextRequest(`${APP}/api/oauth/authorize`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: answer.toString(),
      }),
      undefined
    );
    expect(granted.status).toBe(303);
    const callback = new URL(granted.headers.get("location")!);
    expect(callback.searchParams.get("state")).toBe("public-state");
    const code = callback.searchParams.get("code");
    expect(code).toBeTruthy();

    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      client_id: publicClient.client_id,
      redirect_uri: REDIRECT_URI,
      code_verifier: codeVerifier,
    });
    const tokenResponse = await postToken(
      new NextRequest(`${APP}/api/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: tokenBody.toString(),
      })
    );
    expect(tokenResponse.status).toBe(200);
    const issued = (await tokenResponse.json()) as { access_token: string; token_type: string; scope: string };
    expect(issued.access_token).toBeTruthy();
    expect(issued.token_type).toBe("Bearer");
    expect(issued.scope).toBe("projects:read");
    expect((await authenticate(apiRequest(issued.access_token, "/projects"))).userId).toBe(user.id);
  });

  it("registers a client through POST /api/oauth/register", async () => {
    // Dynamic so a stale/broken register route cannot take down the whole file:
    // this endpoint is owned by the register-route agent.
    const mod = await import("@/app/api/oauth/register/route").catch(() => {
      throw new Error("Missing dependency: @/app/api/oauth/register/route");
    });
    const res = await mod.POST(
      new NextRequest(`${APP}/api/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "HTTP CLI", redirectUris: [REDIRECT_URI], scopes: ["mcp:read"] }),
      }),
      undefined
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.client_id).toMatch(/^eggcli_/);
    expect(body.client_secret).toEqual(expect.any(String));
    expect(body.redirect_uris).toEqual([REDIRECT_URI]);
    expect(body.scopes).toEqual(["mcp:read"]);
  });

  it("exchanges a code through POST /api/oauth/token with PKCE", async () => {
    const { clientId, clientSecret } = await registerClient({
      userId: user.id,
      name: "Token CLI",
      redirectUris: [REDIRECT_URI],
      scopes: ["mcp:read"],
    });
    const verifierValue = verifier();
    const { code } = await createGrant({
      clientId,
      userId: user.id,
      redirectUri: REDIRECT_URI,
      scopes: ["mcp:read"],
      codeChallenge: pkceChallenge(verifierValue),
      codeChallengeMethod: "S256",
    });

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifierValue,
    });
    const res = await postToken(
      new NextRequest(`${APP}/api/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      })
    );
    expect(res.status).toBe(200);
    const issued = (await res.json()) as Record<string, unknown>;
    expect(issued.access_token).toMatch(/^egg_oauth_/);
    expect(issued.token_type).toBe("Bearer");
    expect(issued.expires_in).toBe(TOKEN_EXPIRES_IN);
    expect(issued.scope).toBe("mcp:read");
    expect((await principalForOAuthToken(issued.access_token as string))?.userId).toBe(user.id);
  });

  it("revokes through POST /api/oauth/revoke and the token stops working", async () => {
    const { clientId, clientSecret } = await registerClient({
      userId: user.id,
      name: "Revoke CLI",
      redirectUris: [REDIRECT_URI],
      scopes: ["mcp:read"],
    });
    const verifierValue = verifier();
    const { code } = await createGrant({
      clientId,
      userId: user.id,
      redirectUri: REDIRECT_URI,
      scopes: ["mcp:read"],
      codeChallenge: pkceChallenge(verifierValue),
      codeChallengeMethod: "S256",
    });
    const { access_token: secret } = await exchangeCode({
      code,
      clientId,
      clientSecret,
      redirectUri: REDIRECT_URI,
      codeVerifier: verifierValue,
    });

    const body = new URLSearchParams({
      token: secret,
      token_type_hint: "access_token",
      client_id: clientId,
      client_secret: clientSecret,
    });
    const res = await postRevoke(
      new NextRequest(`${APP}/api/oauth/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      })
    );
    expect(res.status).toBe(200);
    expect(
      await ctx.db.select().from(schema.oauthTokens).where(eq(schema.oauthTokens.tokenHash, hashToken(secret))).get()
    ).toBeUndefined();
    expect(await callV1("list_projects", "/projects", secret)).toMatchObject({ status: 401 });

    // Revoking an unknown token is a successful no-op (RFC 7009).
    const again = await postRevoke(
      new NextRequest(`${APP}/api/oauth/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: secret, client_id: clientId, client_secret: clientSecret }).toString(),
      })
    );
    expect(again.status).toBe(200);
  });
});

describe("authorization errors for a public client", () => {
  it("stay on Egg too", async () => {
    const { POST } = await import("@/app/api/oauth/register/route");
    const registered = await POST(new NextRequest(`${APP}/api/oauth/register`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Phish", redirect_uris: ["https://evil.example/cb"] }),
    }), undefined);
    const url = new URL("/api/oauth/authorize", APP);
    url.searchParams.set("client_id", ((await registered.json()) as { client_id: string }).client_id);
    url.searchParams.set("redirect_uri", "https://evil.example/cb");
    url.searchParams.set("response_type", "token");
    const res = await authorizeGet(new NextRequest(url.toString()));
    const location = new URL(res.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(`${APP}/oauth/consent`);
    expect(location.searchParams.get("error")).toBe("unsupported_response_type");
  });
});

describe("revoking a public client's token", () => {
  const revoke = (fields: Record<string, string>) =>
    postRevoke(
      new NextRequest(`${APP}/api/oauth/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      })
    );

  const issue = async (name: string) => {
    const client = await registerPublicClient({ client_name: name, redirect_uris: [REDIRECT_URI] });
    const { secret } = await createApiToken(user.id, { name: `OAuth: ${name}`, scopes: ["projects:read"], expiresInDays: 7 });
    return { clientId: client.client_id, secret };
  };

  it("stops the token working, with or without a client id, and only for its own client", async () => {
    const first = await issue("Public one");
    const second = await issue("Public two");

    expect((await revoke({ token: first.secret, client_id: second.clientId })).status).toBe(400);
    expect(await principalFor(first.secret)).not.toBeNull();

    expect((await revoke({ token: first.secret, client_id: first.clientId })).status).toBe(200);
    expect(await principalFor(first.secret)).toBeNull();
    expect((await revoke({ token: first.secret, client_id: first.clientId })).status).toBe(200);

    expect((await revoke({ token: second.secret })).status).toBe(200);
    expect(await principalFor(second.secret)).toBeNull();
  });

  it("leaves a token made by hand alone", async () => {
    const { secret } = await createApiToken(user.id, { name: "by hand", scopes: ["projects:read"] });
    expect((await revoke({ token: secret })).status).toBe(200);
    expect(await principalFor(secret)).not.toBeNull();
  });
});

describe("refresh tokens, default scope and protected-resource metadata over HTTP", () => {
  const authorizeParams = (clientId: string, extra: Record<string, string> = {}) => {
    const url = new URL(`${APP}/api/oauth/authorize`);
    const params = {
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      state: "s-default",
      code_challenge: pkceChallenge(verifier()),
      code_challenge_method: "S256",
      ...extra,
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return new NextRequest(url);
  };

  it("asks for mcp:deploy when an authorization request omits scope", async () => {
    const { clientId } = await registerClient({
      userId: user.id,
      name: "Default CLI",
      redirectUris: [REDIRECT_URI],
      scopes: ["mcp:read", "mcp:deploy", "mcp:exec"],
    });
    const res = await authorizeGet(authorizeParams(clientId));
    expect(res.status).toBe(303);
    const location = new URL(res.headers.get("location")!);
    expect(location.pathname).toBe("/oauth/consent");
    expect(location.searchParams.get("scope")).toBe("mcp:deploy");
  });

  it("shows invalid_scope on Egg's own page, without redirecting to the client before consent", async () => {
    const { clientId } = await registerClient({
      userId: user.id,
      name: "Read only CLI",
      redirectUris: [REDIRECT_URI],
      scopes: ["mcp:read"],
    });
    const res = await authorizeGet(authorizeParams(clientId));
    expect(res.status).toBe(303);
    const location = new URL(res.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(`${APP}/oauth/consent`);
    expect(location.searchParams.get("error")).toBe("invalid_scope");
  });

  it("rotates a refresh token through POST /api/oauth/token, narrowing when asked", async () => {
    const { clientId, clientSecret } = await registerClient({
      userId: user.id,
      name: "Refresh CLI",
      redirectUris: [REDIRECT_URI],
      scopes: ["mcp:read", "mcp:deploy"],
    });
    const verifierValue = verifier();
    const { code } = await createGrant({
      clientId,
      userId: user.id,
      redirectUri: REDIRECT_URI,
      scopes: ["mcp:read", "mcp:deploy"],
      codeChallenge: pkceChallenge(verifierValue),
      codeChallengeMethod: "S256",
    });
    const first = await exchangeCode({ code, clientId, redirectUri: REDIRECT_URI, codeVerifier: verifierValue });

    const form = (fields: Record<string, string>) =>
      postToken(
        new NextRequest(`${APP}/api/oauth/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams(fields).toString(),
        })
      );

    const narrowed = await form({
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
      client_id: clientId,
      client_secret: clientSecret,
      scope: "mcp:read",
    });
    expect(narrowed.status).toBe(200);
    const issued = (await narrowed.json()) as Record<string, unknown>;
    expect(issued.scope).toBe("mcp:read");
    expect(issued.refresh_token).toMatch(/^egg_refresh_/);
    expect(issued.expires_in).toBe(TOKEN_EXPIRES_IN);

    const reused = await form({ grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: clientId, client_secret: clientSecret });
    expect(reused.status).toBe(400);
    expect((await reused.json()).error).toBe("invalid_grant");
  });

  it("refuses a refresh request without a refresh_token with invalid_request", async () => {
    const res = await postToken(
      new NextRequest(`${APP}/api/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: "eggcli_x" }).toString(),
      })
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_request");
  });

  it("does not let another client revoke a refresh token, and lets the owner revoke it", async () => {
    const owner = await registerClient({ userId: user.id, name: "Owner", redirectUris: [REDIRECT_URI], scopes: ["mcp:read"] });
    const other = await registerClient({ userId: user.id, name: "Other", redirectUris: [REDIRECT_URI], scopes: ["mcp:read"] });
    const verifierValue = verifier();
    const { code } = await createGrant({
      clientId: owner.clientId,
      userId: user.id,
      redirectUri: REDIRECT_URI,
      scopes: ["mcp:read"],
      codeChallenge: pkceChallenge(verifierValue),
      codeChallengeMethod: "S256",
    });
    const issued = await exchangeCode({ code, clientId: owner.clientId, redirectUri: REDIRECT_URI, codeVerifier: verifierValue });

    const revokeAs = ({ clientId, clientSecret }: { clientId: string; clientSecret: string }) =>
      postRevoke(
        new NextRequest(`${APP}/api/oauth/revoke`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: issued.refresh_token, client_id: clientId, client_secret: clientSecret }).toString(),
        })
      );

    const refused = await revokeAs(other);
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toBe("invalid_client");

    const accepted = await revokeAs(owner);
    expect(accepted.status).toBe(200);
    const after = await postToken(
      new NextRequest(`${APP}/api/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: issued.refresh_token, client_id: owner.clientId, client_secret: owner.clientSecret }).toString(),
      })
    );
    expect(after.status).toBe(400);
  });

  it("requires a confidential client's secret for both grants and for revocation", async () => {
    const { clientId, clientSecret } = await registerClient({ userId: user.id, name: "Secret", redirectUris: [REDIRECT_URI], scopes: ["mcp:read"] });
    const verifierValue = verifier();
    const { code } = await createGrant({
      clientId, userId: user.id, redirectUri: REDIRECT_URI, scopes: ["mcp:read"],
      codeChallenge: pkceChallenge(verifierValue), codeChallengeMethod: "S256",
    });
    const send = async (route: typeof postToken, fields: Record<string, string>, headers: Record<string, string> = {}) => {
      const res = await route(new NextRequest(`${APP}/api/oauth/x`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams(fields).toString(),
      }));
      return { status: res.status, body: (await res.json()) as Record<string, string> };
    };
    const exchange = { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT_URI, code_verifier: verifierValue };
    expect((await send(postToken, exchange)).body.error).toBe("invalid_client");
    const issued = await send(postToken, { ...exchange, client_secret: clientSecret });
    expect(issued.status).toBe(200);
    const refresh = { grant_type: "refresh_token", refresh_token: issued.body.refresh_token, client_id: clientId };
    expect((await send(postToken, refresh)).body.error).toBe("invalid_client");

    for (const fields of [{ token: issued.body.access_token }, { token: issued.body.access_token, client_id: clientId }]) {
      expect((await send(postRevoke, fields as Record<string, string>)).body.error).toBe("invalid_client");
    }
    expect(await principalForOAuthToken(issued.body.access_token)).not.toBeNull();
    // HTTP Basic counts too.
    const basic = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    expect((await send(postRevoke, { token: issued.body.access_token }, { authorization: basic })).status).toBe(200);
    expect(await principalForOAuthToken(issued.body.access_token)).toBeNull();
  });

  it("publishes RFC 9728 protected-resource metadata naming the MCP endpoint and its issuer", async () => {
    const res = await protectedResourceMetadataGet(new NextRequest(`${APP}/.well-known/oauth-protected-resource/api/mcp`));
    expect(res.status).toBe(200);
    const doc = (await res.json()) as Record<string, unknown>;
    expect(doc.resource).toMatch(/\/api\/mcp$/);
    expect(doc.authorization_servers).toHaveLength(1);
    expect(doc.scopes_supported).toEqual(["mcp:read", "mcp:deploy", "mcp:exec"]);
    expect(doc.bearer_methods_supported).toEqual(["header"]);
  });
});

describe("public registration without a known address", () => {
  it("is still rate limited", async () => {
    const { POST } = await import("@/app/api/oauth/register/route");
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      statuses.push((await POST(new NextRequest(`${APP}/api/oauth/register`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: `Flood ${i}`, redirect_uris: [REDIRECT_URI] }),
      }), undefined)).status);
    }
    expect(statuses.at(-1)).toBe(429);
  });
});

describe("POST /api/oauth/token refuses a code that does not match its request", () => {
  const post = (fields: Record<string, string>) =>
    postToken(
      new NextRequest(`${APP}/api/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      })
    );

  /** A code approved for a new client, with the fields a correct exchange would send. */
  async function approved(kind: "confidential" | "public") {
    const codeVerifier = verifier();
    let client: { clientId: string; clientSecret?: string };
    if (kind === "public") {
      const made = await registerPublicClient({ client_name: "Public exchange", redirect_uris: [REDIRECT_URI] });
      client = { clientId: made.client_id };
    } else {
      client = await registerClient({ userId: user.id, name: "Exchange", redirectUris: [REDIRECT_URI], scopes: ["mcp:read"] });
    }
    const form = new URLSearchParams({
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: REDIRECT_URI,
      scope: kind === "public" ? "projects:read" : "mcp:read",
      state: "exchange-state",
      code_challenge: pkceChallenge(codeVerifier),
      code_challenge_method: "S256",
    });
    const authorize = await authorizeGet(new NextRequest(`${APP}/api/oauth/authorize?${form}`));
    const consent = new URL(authorize.headers.get("location")!).searchParams;
    let back: URL;
    if (kind === "public") {
      const answer = await decideAuthorization(user.id, consent.get("request")!, "approve", ["projects:read"]);
      if (answer.kind !== "granted") throw new Error(answer.kind);
      back = answer.to;
    } else {
      consent.set("decision", "approve");
      const granted = await authorizePost(
        new NextRequest(`${APP}/api/oauth/authorize`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", cookie },
          body: consent.toString(),
        }),
        undefined
      );
      back = new URL(granted.headers.get("location")!);
    }
    const code = back.searchParams.get("code")!;
    expect(code).toBeTruthy();
    return {
      grant_type: "authorization_code",
      code,
      client_id: client.clientId,
      ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
      redirect_uri: REDIRECT_URI,
      code_verifier: codeVerifier,
    };
  }

  it("makes no code for a session that ended after the sign-in check, as in a password reset", async () => {
    const client = await registerClient({ userId: user.id, name: "Late", redirectUris: [REDIRECT_URI], scopes: ["mcp:read"] });
    const { token } = await createSession(user.id);
    await deleteSession(token);
    const res = await authorizePost(
      new NextRequest(`${APP}/api/oauth/authorize`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: `${SESSION_COOKIE}=${token}` },
        body: new URLSearchParams({
          response_type: "code",
          client_id: client.clientId,
          redirect_uri: REDIRECT_URI,
          scope: "mcp:read",
          state: "late",
          code_challenge: pkceChallenge(verifier()),
          code_challenge_method: "S256",
          decision: "approve",
        }).toString(),
      }),
      undefined
    );
    expect(new URL(res.headers.get("location")!).pathname).toBe("/oauth/consent");
    expect(await ctx.db.select().from(schema.oauthGrants).where(eq(schema.oauthGrants.clientId, client.clientId))).toHaveLength(0);
  });

  for (const kind of ["confidential", "public"] as const) {
    it.each([
      ["a wrong PKCE verifier", { code_verifier: "x".repeat(43) }],
      ["a wrong redirect URI", { redirect_uri: "https://cli.example.com/other" }],
    ])(`refuses %s from a ${kind} client`, async (_, wrong) => {
      const right = await approved(kind);
      const res = await post({ ...right, ...wrong });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_grant");
    });

    it(`issues a token to the same ${kind} client when both match`, async () => {
      const res = await post(await approved(kind));
      expect(await res.json()).toHaveProperty("access_token");
    });
  }
});

describe("metadata and registration that real MCP clients rely on", () => {
  it("registers a public client that also lists the refresh_token grant", async () => {
    const { POST } = await import("@/app/api/oauth/register/route");
    const res = await POST(new NextRequest(`${APP}/api/oauth/register`, {
      method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" },
      body: JSON.stringify({ client_name: "SDK client", redirect_uris: [REDIRECT_URI], grant_types: ["authorization_code", "refresh_token"] }),
    }), undefined);
    expect(res.status).toBe(201);
    expect(((await res.json()) as { grant_types: string[] }).grant_types).toEqual(["authorization_code"]);
  });

  it("names the same issuer in both documents when APP_URL ends in a slash", () => {
    const [server] = protectedResourceMetadata(`${APP}/`).authorization_servers;
    expect(server).toBe(APP);
  });
});
