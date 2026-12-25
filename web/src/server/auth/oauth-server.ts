import { createHash } from "node:crypto";
import { and, asc, count, eq, gt, inArray, isNull, lt, notInArray } from "drizzle-orm";
import { z } from "zod";
import { audit } from "@/server/audit";
import {
  SCOPES,
  apiScopesForMcpScopes,
  createApiToken,
  revokeApiToken,
  type Scope,
} from "@/server/api-tokens";
import { config, isLoopbackHost } from "@/server/config";
import { newId, randomToken, safeEqual, sha256Hex } from "@/server/crypto";
import { getDb, schema, withLockRetry } from "@/server/db";
import { HttpError } from "@/server/http";
import { OAUTH_SCOPES, type McpScope } from "@/server/oauth";

/** Public OAuth for API-token clients: PKCE S256 and browser consent mint ordinary tokens governed by the existing API caps and scope checks. */

/** One authorization request (and its code) lives this long, start to finish. */
export const CODE_MINUTES = 10;
/** OAuth tokens are minted with the same short ceiling a container-scope token gets. */
export const ACCESS_TOKEN_DAYS = 7;
/** RFC 7591 registration caps. Soft, instance-wide; a self-hosted Egg needs few clients. */
const MAX_REDIRECT_URIS = 10;
const MAX_CLIENTS = 500;
const CLIENT_GRACE_MS = 15 * 60 * 1000;
/** What a client gets when it asks for no scope at all. */
const DEFAULT_REQUESTED_SCOPES: readonly Scope[] = ["projects:read"];
/** SHA-256 of a 32-byte verifier, base64url: 43 characters, no padding. */
const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const CODE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

/** The app's own base URL, without a trailing slash, like `hackclub.ts` builds its redirect URI. */
export function baseUrl(): string {
  return config().APP_URL.replace(/\/$/, "");
}

// ------------------------------------------------------------------ registration

/** RFC 7591 permits unknown metadata; this server accepts public clients and the authorization-code grant only. */
const redirectUriInput = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine((raw) => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return false;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;
    // A URL with credentials or a fragment is never a redirect destination.
    if (url.username || url.password || url.hash) return false;
    // Plain HTTP only for a client on the same machine, where TLS proves nothing anyway.
    return url.protocol === "https:" || isLoopbackHost(url.hostname);
  }, "Redirect URIs must be absolute https URLs (http is allowed only for localhost).");

export const registrationInput = z.object({
  client_name: z.string().trim().min(1, "Give the client a name.").max(100),
  redirect_uris: z.array(redirectUriInput).min(1, "Give at least one redirect URI.").max(MAX_REDIRECT_URIS),
  token_endpoint_auth_method: z.literal("none").optional(),
  grant_types: z.array(z.literal("authorization_code")).min(1).optional(),
  response_types: z.array(z.literal("code")).min(1).optional(),
});

export type RegisteredClient = {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: "none";
  grant_types: string[];
  response_types: string[];
};

/** Register an OAuth client (RFC 7591). Public client: the response carries no secret. */
export async function registerClient(raw: unknown, now = new Date()): Promise<RegisteredClient> {
  const input = registrationInput.parse(raw);
  const db = await getDb();
  const row = {
    id: newId(),
    name: input.client_name,
    redirectUris: JSON.stringify(input.redirect_uris),
    createdAt: now,
  };
  await withLockRetry(() =>
    db.transaction(async (tx) => {
      const held = (await tx.select({ n: count() }).from(schema.publicOAuthClients).get())?.n ?? 0;
      const excess = held - MAX_CLIENTS + 1;
      if (excess > 0) {
        // Anyone can register, so make room: drop the oldest clients nobody approved or is being asked about.
        const waiting = tx.select({ id: schema.oauthCodes.clientId }).from(schema.oauthCodes).where(gt(schema.oauthCodes.expiresAt, now));
        const unused = await tx
          .select({ id: schema.publicOAuthClients.id })
          .from(schema.publicOAuthClients)
          .where(and(
            isNull(schema.publicOAuthClients.grantedAt),
            notInArray(schema.publicOAuthClients.id, waiting),
            // Its user may still be signing in: a burst of registrations must not push it out meanwhile.
            lt(schema.publicOAuthClients.createdAt, new Date(now.getTime() - CLIENT_GRACE_MS))
          ))
          .orderBy(asc(schema.publicOAuthClients.createdAt))
          .limit(excess);
        if (unused.length < excess) {
          throw new HttpError(400, "This Egg already has its full number of OAuth clients registered.", "limit");
        }
        await tx.delete(schema.publicOAuthClients).where(inArray(schema.publicOAuthClients.id, unused.map((c) => c.id)));
      }
      await tx.insert(schema.publicOAuthClients).values(row);
    })
  );
  return {
    client_id: row.id,
    client_name: row.name,
    redirect_uris: input.redirect_uris,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code"],
    response_types: ["code"],
  };
}

/** Identify the public API-token flow without touching main's user-owned MCP clients. */
export async function isPublicOAuthClient(clientId: string): Promise<boolean> {
  if (!clientId) return false;
  const db = await getDb();
  const row = await db
    .select({ id: schema.publicOAuthClients.id })
    .from(schema.publicOAuthClients)
    .where(eq(schema.publicOAuthClients.id, clientId))
    .get();
  return row !== undefined;
}

function parseRedirectUris(raw: string): string[] {
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) ? list.filter((u): u is string => typeof u === "string") : [];
  } catch {
    return [];
  }
}

function parseScopes(raw: string): Scope[] {
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list)
      ? list.filter((s): s is Scope => (SCOPES as readonly string[]).includes(s as string))
      : [];
  } catch {
    return [];
  }
}

/** The scopes a client asked for, or the default when it asked for none. */
function requestedScopes(raw: string): { ok: true; scopes: Scope[] } | { ok: false } {
  const asked = [...new Set(raw.trim().split(/\s+/).filter(Boolean))];
  const isMcp = (s: string): s is McpScope => (OAUTH_SCOPES as readonly string[]).includes(s);
  if (asked.some((s) => !isMcp(s) && !(SCOPES as readonly string[]).includes(s))) return { ok: false };
  // The advertised mcp:* scopes stand for API permissions, which the consent screen lists one by one.
  const scopes = [...new Set([...asked.filter((s) => !isMcp(s)), ...apiScopesForMcpScopes(asked.filter(isMcp))])] as Scope[];
  return { ok: true, scopes: scopes.length > 0 ? scopes : [...DEFAULT_REQUESTED_SCOPES] };
}

// -------------------------------------------------------------------- authorize

/** Only verified client redirects may receive OAuth errors; unknown clients and URIs get an error page. */
export type AuthorizeCheck =
  | {
      ok: true;
      client: { id: string; name: string };
      redirectUri: string;
      scopes: Scope[];
      state: string | null;
      codeChallenge: string;
    }
  | { ok: false; redirectTo: URL };

/** Every answer to the client, granted or refused, carries our issuer (RFC 9207). */
function answerUrl(redirectUri: string, extra: Record<string, string>): URL {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, value);
  url.searchParams.set("iss", baseUrl());
  return url;
}

/** Validate an authorize request's query parameters. */
export async function checkAuthorize(params: URLSearchParams): Promise<AuthorizeCheck> {
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const db = await getDb();
  const client = clientId
    ? await db.select().from(schema.publicOAuthClients).where(eq(schema.publicOAuthClients.id, clientId)).get()
    : null;
  if (!client || !redirectUri || !parseRedirectUris(client.redirectUris).includes(redirectUri)) {
    throw new HttpError(
      400,
      "Unknown OAuth client or redirect URI. Register the client first, then use exactly the redirect URI it registered.",
      "invalid_client"
    );
  }
  const state = params.get("state");
  const back = (extra: Record<string, string>) => ({
    ok: false as const,
    redirectTo: answerUrl(redirectUri, { ...(state !== null && state.length <= 2000 ? { state } : {}), ...extra }),
  });

  if (state !== null && state.length > 2000) return back({ error: "invalid_request", error_description: "The state value is too long." });
  if (params.get("response_type") !== "code") return back({ error: "unsupported_response_type" });

  const codeChallenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !CODE_CHALLENGE.test(codeChallenge)) {
    return back({
      error: "invalid_request",
      error_description: "Send a PKCE code_challenge of 43 base64url characters with code_challenge_method S256.",
    });
  }

  const scope = requestedScopes(params.get("scope") ?? "");
  if (!scope.ok) return back({ error: "invalid_scope" });

  // RFC 8707 resource indicators: this authorization server has one audience
  // (Egg itself), so a `resource` parameter is accepted and ignored.

  return {
    ok: true,
    client: { id: client.id, name: client.name },
    redirectUri,
    scopes: scope.scopes,
    state: state === null ? null : state,
    codeChallenge,
  };
}

/** Expired, answered and spent rows are worthless: drop them when one more arrives. */
async function cleanupCodes(now: Date) {
  const db = await getDb();
  await db.delete(schema.oauthCodes).where(lt(schema.oauthCodes.expiresAt, now));
}

export async function startAuthorization(
  userId: string,
  check: Extract<AuthorizeCheck, { ok: true }>,
  now = new Date()
): Promise<string> {
  const db = await getDb();
  await cleanupCodes(now);
  const id = randomToken(32);
  await db.insert(schema.oauthCodes).values({
    id,
    userId,
    clientId: check.client.id,
    scopes: JSON.stringify(check.scopes),
    redirectUri: check.redirectUri,
    state: check.state,
    codeChallenge: check.codeChallenge,
    status: "pending",
    createdAt: now,
    expiresAt: new Date(now.getTime() + CODE_MINUTES * 60_000),
  });
  return id;
}

export type PendingConsent = {
  scopes: Scope[];
  clientName: string;
  redirectUri: string;
};

/** The consent screen's data: only its owner's session may see a pending request. */
export async function pendingConsent(requestId: string, userId: string, now = new Date()): Promise<PendingConsent | null> {
  if (!requestId || requestId.length > 200) return null;
  const db = await getDb();
  const row = await db
    .select({
      scopes: schema.oauthCodes.scopes,
      redirectUri: schema.oauthCodes.redirectUri,
      clientName: schema.publicOAuthClients.name,
    })
    .from(schema.oauthCodes)
    .innerJoin(schema.publicOAuthClients, eq(schema.publicOAuthClients.id, schema.oauthCodes.clientId))
    .where(
      and(
        eq(schema.oauthCodes.id, requestId),
        eq(schema.oauthCodes.userId, userId),
        eq(schema.oauthCodes.status, "pending"),
        gt(schema.oauthCodes.expiresAt, now)
      )
    )
    .get();
  if (!row) return null;
  return { scopes: parseScopes(row.scopes), clientName: row.clientName, redirectUri: row.redirectUri };
}

/** What answering the consent screen produced. */
export type ConsentAnswer =
  | { kind: "granted"; to: URL }
  | { kind: "denied"; to: URL }
  /** The request was already answered, expired, or belongs to someone else. */
  | { kind: "gone" }
  /** Approved with every scope unchecked: nothing to mint. */
  | { kind: "empty" };

/** Consent can only narrow requested scopes, and each pending request can be answered once. */
export async function decideAuthorization(
  userId: string,
  requestId: string,
  decision: "approve" | "deny",
  chosen: readonly string[],
  now = new Date()
): Promise<ConsentAnswer> {
  if (!requestId || requestId.length > 200) return { kind: "gone" };
  const db = await getDb();
  const row = await db
    .select()
    .from(schema.oauthCodes)
    .where(and(eq(schema.oauthCodes.id, requestId), eq(schema.oauthCodes.userId, userId)))
    .get();
  if (!row || row.status !== "pending" || row.expiresAt.getTime() <= now.getTime()) return { kind: "gone" };

  const clientName =
    (await db
      .select({ name: schema.publicOAuthClients.name })
      .from(schema.publicOAuthClients)
      .where(eq(schema.publicOAuthClients.id, row.clientId))
      .get())?.name ?? "an app";
  const to = new URL(row.redirectUri);
  to.searchParams.set("iss", baseUrl());
  if (row.state) to.searchParams.set("state", row.state);

  if (decision === "deny") {
    await db.delete(schema.oauthCodes).where(and(eq(schema.oauthCodes.id, row.id), eq(schema.oauthCodes.status, "pending")));
    await audit(userId, "oauth.deny", row.clientId, { client: clientName });
    to.searchParams.set("error", "access_denied");
    return { kind: "denied", to };
  }

  const asked = parseScopes(row.scopes);
  const picked = [...new Set(chosen)].filter((s) => asked.includes(s as Scope)) as Scope[];
  if (picked.length === 0) return { kind: "empty" };

  const issued = await db
    .update(schema.oauthCodes)
    .set({ status: "issued", scopes: JSON.stringify(picked) })
    .where(
      and(
        eq(schema.oauthCodes.id, row.id),
        eq(schema.oauthCodes.userId, userId),
        eq(schema.oauthCodes.status, "pending"),
        gt(schema.oauthCodes.expiresAt, now)
      )
    )
    .returning({ id: schema.oauthCodes.id });
  if (issued.length === 0) return { kind: "gone" };

  await db.update(schema.publicOAuthClients).set({ grantedAt: now }).where(eq(schema.publicOAuthClients.id, row.clientId));
  await audit(userId, "oauth.grant", row.clientId, { client: clientName, scopes: picked.join(", ") });
  to.searchParams.set("code", row.id);
  return { kind: "granted", to };
}

// ----------------------------------------------------------------------- token

/** An RFC 6749 §5.2 token-endpoint error, answered verbatim by the token route. */
export class OAuthTokenError extends Error {
  constructor(
    readonly error: string,
    readonly description: string
  ) {
    super(description);
    this.name = "OAuthTokenError";
  }
}

export type TokenGrant = {
  accessToken: string;
  tokenType: "Bearer";
  /** Seconds until the token expires. */
  expiresIn: number;
  scope: string;
};

/** Exchanges a single-use code only for its registered client and redirect URI, after the PKCE verifier matches. */
export async function exchangeCode(form: URLSearchParams, now = new Date()): Promise<TokenGrant> {
  const want = (key: string) => (form.get(key) ?? "").trim();
  const clientId = want("client_id");
  const code = want("code");
  const redirectUri = want("redirect_uri");
  const verifier = want("code_verifier");

  if (want("grant_type") !== "authorization_code") {
    throw new OAuthTokenError("unsupported_grant_type", "Only the authorization_code grant is supported.");
  }
  if (!clientId || !code || !redirectUri || !verifier) {
    throw new OAuthTokenError("invalid_request", "Send client_id, code, redirect_uri and code_verifier.");
  }

  const db = await getDb();
  await cleanupCodes(now);
  const row = code
    ? await db.select().from(schema.oauthCodes).where(eq(schema.oauthCodes.id, code)).get()
    : null;
  const client =
    row && row.clientId === clientId
      ? await db.select().from(schema.publicOAuthClients).where(eq(schema.publicOAuthClients.id, clientId)).get()
      : null;
  if (!client || !row || row.status !== "issued" || row.expiresAt.getTime() <= now.getTime()) {
    throw new OAuthTokenError("invalid_grant", "That authorization code is not valid.");
  }
  if (row.redirectUri !== redirectUri) {
    throw new OAuthTokenError("invalid_grant", "The redirect URI does not match the authorization request.");
  }
  if (!CODE_VERIFIER.test(verifier) || !safeEqual(createHash("sha256").update(verifier).digest("base64url"), row.codeChallenge)) {
    throw new OAuthTokenError("invalid_grant", "The PKCE code_verifier does not match the authorization request.");
  }

  // Spend the code first, exactly once: two exchanges of one code cannot both win.
  const spent = await db
    .update(schema.oauthCodes)
    .set({ status: "used" })
    .where(
      and(
        eq(schema.oauthCodes.id, code),
        eq(schema.oauthCodes.status, "issued"),
        gt(schema.oauthCodes.expiresAt, now)
      )
    )
    .returning({ id: schema.oauthCodes.id });
  if (spent.length === 0) throw new OAuthTokenError("invalid_grant", "That authorization code is not valid.");

  // Use the shared issuance path so API caps and audit logging stay consistent.
  const scopes = parseScopes(row.scopes);
  const { secret, token } = await createApiToken(
    row.userId,
    { name: tokenName(client.name), scopes, expiresInDays: ACCESS_TOKEN_DAYS },
    now
  );
  // A password reset removes this code and every token in one transaction. One that ran between spending
  // the code and issuing the token could not see the token, so it is withdrawn here.
  const stillHeld = await db.select({ id: schema.oauthCodes.id }).from(schema.oauthCodes).where(eq(schema.oauthCodes.id, code)).get();
  if (!stillHeld) {
    await db.update(schema.apiTokens).set({ revokedAt: now }).where(eq(schema.apiTokens.id, token.id));
    throw new OAuthTokenError("invalid_grant", "That authorization code is not valid.");
  }
  return {
    accessToken: secret,
    tokenType: "Bearer",
    expiresIn: Math.max(1, Math.round((new Date(token.expiresAt).getTime() - now.getTime()) / 1000)),
    scope: scopes.join(" "),
  };
}

const tokenName = (clientName: string) => `OAuth: ${clientName}`.slice(0, 60);

/**
 * Revoke an access token issued to a public client. It is an ordinary API token named for the client,
 * so it is found by hash. Tokens made by hand, unknown ones and already revoked ones are left alone.
 * With a client id, a token of another client is refused.
 */
export async function revokePublicToken(secret: string, clientId?: string): Promise<void> {
  const db = await getDb();
  const row = await db.select().from(schema.apiTokens).where(eq(schema.apiTokens.hash, sha256Hex(secret))).get();
  if (!row || row.revokedAt || !row.name.startsWith("OAuth: ")) return;
  if (clientId) {
    const client = await db.select().from(schema.publicOAuthClients).where(eq(schema.publicOAuthClients.id, clientId)).get();
    if (!client || tokenName(client.name) !== row.name) {
      throw new OAuthTokenError("invalid_client", "That token was issued to another client.");
    }
  }
  await revokeApiToken(row.userId, row.id);
}

// -------------------------------------------------------------------- metadata

/** RFC 8414 authorization server metadata. Served at the root well-known path and the MCP path-inserted one. */
export function authorizationServerMetadata() {
  const base = baseUrl();
  return {
    issuer: base,
    authorization_endpoint: `${base}/api/oauth/authorize`,
    token_endpoint: `${base}/api/oauth/token`,
    registration_endpoint: `${base}/api/oauth/register`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
    code_challenge_methods_supported: ["S256"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    revocation_endpoint: `${base}/api/oauth/revoke`,
    scopes_supported: [...new Set([...OAUTH_SCOPES, ...SCOPES])],
  };
}
