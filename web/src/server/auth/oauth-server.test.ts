import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { apiScopesForMcpScopes, principalFor } from "@/server/api-tokens";
import {
  decideAuthorization,
  checkAuthorize,
  exchangeCode,
  isPublicOAuthClient,
  registerClient,
  startAuthorization,
} from "@/server/auth/oauth-server";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
const REDIRECT = "http://127.0.0.1:4000/callback";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

beforeAll(async () => {
  ctx = await useFreshDb();
  userId = (await upsertUser({ id: "public-oauth", name: "Sam", email: null, slackId: null })).id;
});
afterAll(async () => ctx.cleanup());
beforeEach(async () => {
  await ctx.db.delete(schema.oauthCodes);
  await ctx.db.delete(schema.publicOAuthClients);
  await ctx.db.delete(schema.apiTokens);
});

const register = (name = "MCP client", now?: Date) => registerClient({ client_name: name, redirect_uris: [REDIRECT] }, now);
const params = (clientId: string, scope: string) =>
  new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    scope,
  });

async function pending(clientId: string, scope: string) {
  const check = await checkAuthorize(params(clientId, scope));
  if (!check.ok) throw new Error(check.redirectTo.searchParams.get("error") ?? "refused");
  return { scopes: check.scopes, requestId: await startAuthorization(userId, check) };
}

async function fill(count: number) {
  const at = new Date("2026-01-01T00:00:00Z");
  await ctx.db.insert(schema.publicOAuthClients).values(
    Array.from({ length: count }, (_, i) => ({ id: `junk-${i}`, name: "Junk", redirectUris: JSON.stringify([REDIRECT]), createdAt: new Date(at.getTime() + i) }))
  );
}

describe("the public client table", () => {
  it("makes room by dropping the oldest client nobody ever approved", async () => {
    await fill(500);
    const client = await register();
    expect(await isPublicOAuthClient(client.client_id)).toBe(true);
    expect(await isPublicOAuthClient("junk-0")).toBe(false);
    expect(await ctx.db.select().from(schema.publicOAuthClients).all()).toHaveLength(500);
  });

  it("never drops an approved client or one waiting at the consent screen", async () => {
    const approved = await register("Approved", new Date("2025-01-01T00:00:00Z"));
    const { requestId, scopes } = await pending(approved.client_id, "projects:read");
    await decideAuthorization(userId, requestId, "approve", scopes);
    await ctx.db.delete(schema.oauthCodes);
    const waiting = await register("Waiting", new Date("2025-01-02T00:00:00Z"));
    await pending(waiting.client_id, "projects:read");
    await fill(498);

    await register("New");

    expect(await isPublicOAuthClient(approved.client_id)).toBe(true);
    expect(await isPublicOAuthClient(waiting.client_id)).toBe(true);
    expect(await isPublicOAuthClient("junk-0")).toBe(false);
  });
});

describe("a client that was just registered", () => {
  it("is not pushed out by a burst of newer registrations", async () => {
    const first = await register("First");
    await ctx.db.insert(schema.publicOAuthClients).values(
      Array.from({ length: 499 }, (_, i) => ({ id: `burst-${i}`, name: "Burst", redirectUris: JSON.stringify([REDIRECT]), createdAt: new Date() }))
    );
    await expect(register("One more")).rejects.toMatchObject({ code: "limit" });
    expect(await isPublicOAuthClient(first.client_id)).toBe(true);
  });
});

describe("the advertised mcp:* scopes", () => {
  it.each(["mcp:read", "mcp:deploy", "mcp:exec"] as const)("asks consent for the permissions %s stands for", async (scope) => {
    const client = await register();
    const { scopes } = await pending(client.client_id, scope);
    expect(scopes.sort()).toEqual(apiScopesForMcpScopes([scope]).sort());
  });

  it("grants only what was left checked", async () => {
    const client = await register();
    const { requestId } = await pending(client.client_id, "mcp:exec");
    const answer = await decideAuthorization(userId, requestId, "approve", ["projects:read", "mcp:exec"]);
    if (answer.kind !== "granted") throw new Error(answer.kind);
    const token = await exchangeCode(
      new URLSearchParams({ grant_type: "authorization_code", client_id: client.client_id, code: answer.to.searchParams.get("code")!, redirect_uri: REDIRECT, code_verifier: VERIFIER })
    );
    expect(token.scope).toBe("projects:read");
    expect((await principalFor(token.accessToken))?.scopes).toEqual(["projects:read"]);
  });

  it("still refuses a scope it does not know", async () => {
    const client = await register();
    await expect(pending(client.client_id, "mcp:everything")).rejects.toThrow("invalid_scope");
  });
});
