import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { config, isLoopbackHost, oidcConfigured } from "@/server/config";

/**
 * Sign in with any OpenID Connect provider (Keycloak, Authentik, Google, Dex,
 * Zitadel, Okta, ...). This is how an instance runs with no Hack Club account at all.
 *
 * What is checked, so a provider cannot be impersonated:
 * - the discovery document names the same issuer that is configured;
 * - the authorization code is exchanged with PKCE and the client secret;
 * - the ID token signature (from the provider's own key set), issuer, audience,
 *   expiry and nonce are verified before anything in it is believed;
 * - for a fresh confirmation, the provider must report a recent sign-in time.
 *
 * Accounts are keyed by the issuer and the provider's `sub`, never by email, so two
 * providers or a changed email can never be merged into someone else's account.
 */

export const OIDC_CALLBACK_PATH = "/api/auth/oidc/callback";
const DISCOVERY_TTL_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8000;
/** A provider that signs ID tokens with a symmetric key, or with none, is refused. */
const ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"];

type FetchLike = typeof fetch;

export type OidcDiscovery = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
};

export type OidcProfile = {
  /** The Egg account id: `oidc:<issuer hash>:<sub>`. */
  id: string;
  name: string;
  email: string | null;
  emailVerified: boolean;
  slackId: null;
};

export class OidcError extends Error {
  constructor(
    message: string,
    /** The `error=` code the sign-in page maps to a sentence. */
    readonly code: "login_failed" | "not_allowed" | "email_unverified" = "login_failed"
  ) {
    super(message);
  }
}

export function oidcRedirectUri() {
  return `${config().APP_URL.replace(/\/$/, "")}${OIDC_CALLBACK_PATH}`;
}

function trimIssuer(issuer: string) {
  return issuer.trim().replace(/\/+$/, "");
}

/** The prefix every account from this provider carries, so another provider's `sub` can never collide. */
export function oidcAccountId(issuer: string, sub: string): string {
  const key = createHash("sha256").update(trimIssuer(issuer)).digest("hex").slice(0, 12);
  return `oidc:${key}:${sub}`;
}

/** The comma-separated allowlist as lower-case domains, or an empty list for "anyone at the provider". */
export function parseAllowedDomains(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((d) => d.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
}

/** True when there is no allowlist, or the address is verified and its domain is on it. */
export function emailDomainAllowed(email: string | null, verified: boolean, allowed: string[]): boolean {
  if (allowed.length === 0) return true;
  if (!email || !verified) return false;
  const at = email.lastIndexOf("@");
  if (at < 1) return false;
  return allowed.includes(email.slice(at + 1).trim().toLowerCase());
}

function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
}

/** Turn the ID token claims (plus userinfo, when it was needed) into an Egg profile. */
export function profileFromClaims(
  issuer: string,
  claims: Record<string, unknown>,
  options: { trustEmail?: boolean; allowedDomains?: string[] } = {}
): OidcProfile {
  const sub = text(claims.sub, 255);
  if (!sub) throw new OidcError("The provider's token has no subject");
  const email = text(claims.email, 254)?.toLowerCase() ?? null;
  const emailVerified = email !== null && (claims.email_verified === true || options.trustEmail === true);
  if (!emailDomainAllowed(email, emailVerified, options.allowedDomains ?? [])) {
    throw new OidcError(
      email && !emailVerified ? "The provider did not verify the email address" : "That email domain may not sign in",
      email && !emailVerified ? "email_unverified" : "not_allowed"
    );
  }
  const name =
    text(claims.name, 120) ??
    text(claims.preferred_username, 120) ??
    text(email?.split("@")[0], 120) ??
    "Egg user";
  return { id: oidcAccountId(issuer, sub), name, email, emailVerified, slackId: null };
}

function assertSecureIssuer(issuer: string) {
  const url = new URL(issuer);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    throw new OidcError("AUTH_OIDC_ISSUER must use https (http is allowed only for localhost)");
  }
}

let discoveryCache: { issuer: string; value: OidcDiscovery; at: number } | null = null;
const jwksCache = new Map<string, JWTVerifyGetKey>();

/** Find the provider's endpoints. Cached for ten minutes; the issuer inside must match the configured one. */
export async function discover(fetchImpl: FetchLike = fetch, now = Date.now()): Promise<OidcDiscovery> {
  const issuer = config().AUTH_OIDC_ISSUER;
  if (!issuer || !oidcConfigured()) throw new OidcError("OpenID Connect sign-in is not configured");
  if (discoveryCache && discoveryCache.issuer === issuer && now - discoveryCache.at < DISCOVERY_TTL_MS) {
    return discoveryCache.value;
  }
  assertSecureIssuer(issuer);
  const res = await fetchImpl(`${trimIssuer(issuer)}/.well-known/openid-configuration`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new OidcError(`The provider's discovery document returned ${res.status}`);
  const doc = (await res.json()) as Partial<OidcDiscovery>;
  if (typeof doc.issuer !== "string" || trimIssuer(doc.issuer) !== trimIssuer(issuer)) {
    throw new OidcError("The provider reports a different issuer than AUTH_OIDC_ISSUER");
  }
  for (const key of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
    if (typeof doc[key] !== "string") throw new OidcError(`The provider's discovery document has no ${key}`);
    assertSecureIssuer(doc[key]);
  }
  const value = doc as OidcDiscovery;
  discoveryCache = { issuer, value, at: now };
  return value;
}

export type OidcAuthRequest = { url: string; state: string; codeVerifier: string; nonce: string };

/** Build the authorization URL with state, nonce and PKCE. `confirm` forces the provider to ask for the password again. */
export async function createOidcAuthRequest(
  options: { confirm?: boolean } = {},
  fetchImpl: FetchLike = fetch
): Promise<OidcAuthRequest> {
  const c = config();
  const doc = await discover(fetchImpl);
  const state = randomBytes(24).toString("base64url");
  const nonce = randomBytes(24).toString("base64url");
  const codeVerifier = randomBytes(48).toString("base64url");
  const url = new URL(doc.authorization_endpoint);
  url.searchParams.set("client_id", c.AUTH_OIDC_CLIENT_ID!);
  url.searchParams.set("redirect_uri", oidcRedirectUri());
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", scopesWithOpenid(c.AUTH_OIDC_SCOPES));
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", createHash("sha256").update(codeVerifier).digest("base64url"));
  url.searchParams.set("code_challenge_method", "S256");
  if (options.confirm) {
    url.searchParams.set("prompt", "login");
    url.searchParams.set("max_age", "0");
  }
  return { url: url.toString(), state, codeVerifier, nonce };
}

export function scopesWithOpenid(raw: string): string {
  const scopes = raw.split(/\s+/).filter(Boolean);
  if (!scopes.includes("openid")) scopes.unshift("openid");
  return scopes.join(" ");
}

function tokenAuth(doc: OidcDiscovery): "basic" | "post" {
  const methods = doc.token_endpoint_auth_methods_supported;
  if (!methods || methods.includes("client_secret_basic")) return "basic";
  return "post";
}

/** How recent a provider-reported sign-in must be for a confirmation, in seconds. */
export const CONFIRM_MAX_AGE_SECONDS = 5 * 60;

/** Check the nonce and, for a confirmation, that the person really signed in again just now. */
export function checkTokenClaims(
  claims: Record<string, unknown>,
  expectedNonce: string,
  options: { confirm?: boolean; now?: number } = {}
) {
  if (typeof claims.nonce !== "string" || claims.nonce !== expectedNonce) {
    throw new OidcError("The ID token's nonce does not match this sign-in");
  }
  if (options.confirm) {
    const now = Math.floor((options.now ?? Date.now()) / 1000);
    const authTime = claims.auth_time;
    // A provider that ignores max_age and sends no auth_time cannot prove the person is here now.
    if (typeof authTime !== "number" || now - authTime > CONFIRM_MAX_AGE_SECONDS) {
      throw new OidcError("The provider did not confirm a sign-in just now");
    }
  }
}

/** Exchange the code, verify the ID token, and read the profile. */
export async function completeOidcLogin(
  code: string,
  codeVerifier: string,
  nonce: string,
  options: { confirm?: boolean; fetchImpl?: FetchLike; keys?: JWTVerifyGetKey } = {}
): Promise<OidcProfile> {
  const c = config();
  const fetchImpl = options.fetchImpl ?? fetch;
  const doc = await discover(fetchImpl);
  const issuer = c.AUTH_OIDC_ISSUER!;
  const clientId = c.AUTH_OIDC_CLIENT_ID!;
  const secret = c.AUTH_OIDC_CLIENT_SECRET!;

  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    redirect_uri: oidcRedirectUri(),
    code,
    code_verifier: codeVerifier,
  });
  if (tokenAuth(doc) === "basic") {
    headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`).toString("base64")}`;
  } else {
    body.set("client_id", clientId);
    body.set("client_secret", secret);
  }
  const tokenRes = await fetchImpl(doc.token_endpoint, {
    method: "POST",
    headers,
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!tokenRes.ok) throw new OidcError(`The provider rejected the sign-in (token ${tokenRes.status})`);
  const token = (await tokenRes.json()) as { id_token?: string; access_token?: string };
  if (!token.id_token) throw new OidcError("The provider returned no ID token");

  let keys = options.keys ?? jwksCache.get(doc.jwks_uri);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(doc.jwks_uri), { timeoutDuration: REQUEST_TIMEOUT_MS });
    jwksCache.set(doc.jwks_uri, keys);
  }
  let claims: Record<string, unknown>;
  try {
    const verified = await jwtVerify(token.id_token, keys, {
      issuer: doc.issuer,
      audience: clientId,
      algorithms: ALGORITHMS,
    });
    claims = { ...verified.payload };
  } catch {
    throw new OidcError("The ID token could not be verified");
  }
  checkTokenClaims(claims, nonce, { confirm: options.confirm });

  // Some providers leave the email out of the ID token. Ask userinfo, but only believe it for the same subject.
  if ((!claims.email || !claims.name) && doc.userinfo_endpoint && token.access_token) {
    try {
      assertSecureIssuer(doc.userinfo_endpoint);
      const infoRes = await fetchImpl(doc.userinfo_endpoint, {
        headers: { authorization: `Bearer ${token.access_token}`, accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (infoRes.ok) {
        const info = (await infoRes.json()) as Record<string, unknown>;
        if (info.sub === claims.sub) {
          for (const key of ["email", "email_verified", "name", "preferred_username"]) {
            if (claims[key] === undefined && info[key] !== undefined) claims[key] = info[key];
          }
        }
      }
    } catch {
      // The ID token alone is enough to sign in; a missing profile only means a plainer name.
    }
  }

  return profileFromClaims(issuer, claims, {
    trustEmail: c.AUTH_OIDC_TRUST_EMAIL,
    allowedDomains: parseAllowedDomains(c.AUTH_OIDC_ALLOWED_DOMAINS),
  });
}

/** Test seam: forget what was discovered. */
export function resetOidcCaches() {
  discoveryCache = null;
  jwksCache.clear();
}
