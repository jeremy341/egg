import { connection, NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/server/auth/current";
import {
  baseUrl as publicOAuthBaseUrl,
  checkAuthorize as checkPublicAuthorize,
  decideAuthorization,
  isPublicOAuthClient,
  startAuthorization,
} from "@/server/auth/oauth-server";
import { oauthCookieName, oauthCookieOptions, RETURN_COOKIE } from "@/server/auth/oauth-cookie";
import { safeNextPath } from "@/server/auth/redirect";
import { readSessionToken } from "@/server/auth/session-cookie";
import { SCOPES } from "@/server/api-tokens";
import { readCappedText } from "@/server/api-v1-http";
import { config } from "@/server/config";
import { readTextLimited } from "@/server/body-limit";
import { authed, handle, HttpError } from "@/server/http";
import { clientIp, enforceRateLimit } from "@/server/rate-limit";
import {
  createGrant,
  DEFAULT_MCP_SCOPE,
  getClient,
  MCP_SCOPES,
  summarizeClient,
  validateRedirectUri,
  type ClientSummary,
} from "@/server/oauth";

/** SHA-256 base64url challenge: exactly 43 unpadded characters. */
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
/** Keep client-supplied state small enough to echo back safely. */
const MAX_STATE_LENGTH = 512;

type AuthorizeRequest = {
  client: ClientSummary;
  redirectUri: string;
  scopes: string[];
  state: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
};

type Reader = (key: string) => string | null;

function fail(code: string): never {
  throw new HttpError(400, code, code);
}

/** GET and POST share validation; POST rechecks hidden fields before granting access. */
async function validateRequest(read: Reader): Promise<AuthorizeRequest> {
  const clientId = read("client_id");
  if (!clientId) fail("invalid_request");

  const row = await getClient(clientId);
  if (!row) fail("invalid_client");
  const client = summarizeClient(row);

  const redirectUri = validateRedirectUri(read("redirect_uri"), client.redirectUris);

  const state = read("state");
  if (!state || state.length > MAX_STATE_LENGTH) fail("invalid_request");

  if (read("response_type") !== "code") fail("unsupported_response_type");

  // An omitted scope means the default (mcp:deploy), which the client must hold.
  // The client can only ask for scopes it registered, so this never widens it.
  const scopeParam = read("scope");
  const scopes = scopeParam
    ? [...new Set(scopeParam.split(/\s+/).filter(Boolean))]
    : [DEFAULT_MCP_SCOPE];
  const known = MCP_SCOPES as readonly string[];
  if (scopes.length === 0 || scopes.some((scope) => !known.includes(scope))) fail("invalid_scope");
  if (scopes.some((scope) => !(client.scopes as readonly string[]).includes(scope))) fail("invalid_scope");

  const codeChallengeMethod = read("code_challenge_method") ?? "S256";
  if (codeChallengeMethod !== "S256") fail("invalid_request");
  const codeChallenge = read("code_challenge");
  if (!codeChallenge || !CHALLENGE_RE.test(codeChallenge)) fail("invalid_request");

  return { client, redirectUri, scopes, state, codeChallenge, codeChallengeMethod: "S256" };
}

/** Send someone who is signed out to sign in, and back to this request afterwards. */
function loginRedirectTo(nextPath: string) {
  const next = safeNextPath(nextPath);
  const url = new URL("/login", config().APP_URL);
  url.searchParams.set("next", next);
  const res = NextResponse.redirect(url, 303);
  // The sign-in methods all land on /projects, where the proxy picks this up again.
  res.cookies.set(oauthCookieName(RETURN_COOKIE), next, oauthCookieOptions());
  return res;
}

/** The consent screen, with only values that already passed validation. */
function consentUrl(request: AuthorizeRequest) {
  const url = new URL("/oauth/consent", config().APP_URL);
  url.searchParams.set("client_id", request.client.clientId);
  url.searchParams.set("redirect_uri", request.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", request.scopes.join(" "));
  url.searchParams.set("state", request.state);
  url.searchParams.set("code_challenge", request.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url;
}

/**
 * Errors are shown here and never sent to the client's redirect URI: nobody has consented yet, and
 * anyone can register a client, so redirecting would make this endpoint an open redirector.
 */
function failureResponse(err: unknown) {
  if (!(err instanceof HttpError)) throw err;
  const url = new URL("/oauth/consent", config().APP_URL);
  url.searchParams.set("error", err.code);
  return NextResponse.redirect(url, 303);
}

const PUBLIC_NO_STORE = { "Cache-Control": "no-store" };

function publicRedirect(url: URL) {
  return NextResponse.redirect(url, { status: 303, headers: PUBLIC_NO_STORE });
}

function publicConsentError(requestId: string, error: "expired" | "scopes") {
  const url = new URL("/oauth/public-consent", publicOAuthBaseUrl());
  url.searchParams.set("request", requestId);
  url.searchParams.set("error", error);
  return publicRedirect(url);
}

async function publicAuthorizeGet(req: NextRequest) {
  const ip = clientIp(req.headers);
  if (ip) enforceRateLimit("signIn", ip);

  const check = await checkPublicAuthorize(req.nextUrl.searchParams);
  if (!check.ok) return failureResponse(new HttpError(400, check.error, check.error));

  const user = await getCurrentUser();
  if (!user) {
    const res = loginRedirectTo(`${req.nextUrl.pathname}${req.nextUrl.search}`);
    res.headers.set("Cache-Control", "no-store");
    return res;
  }

  const requestId = await startAuthorization(user.id, check);
  const consent = new URL("/oauth/public-consent", publicOAuthBaseUrl());
  consent.searchParams.set("request", requestId);
  return publicRedirect(consent);
}

async function publicAuthorizePost(body: string) {
  const user = await authed();
  const form = new URLSearchParams(body);
  const requestId = (form.get("request") ?? "").slice(0, 200);
  const decision = form.get("decision") === "deny" ? "deny" : "approve";
  const chosen = form.getAll("scopes").slice(0, SCOPES.length);

  const answer = await decideAuthorization(user.id, requestId, decision, chosen);
  switch (answer.kind) {
    case "granted":
    case "denied":
      return publicRedirect(answer.to);
    case "empty":
      return publicConsentError(requestId, "scopes");
    default:
      return publicConsentError(requestId, "expired");
  }
}

/** GET /authorize begins sign-in or consent; errors are shown on Egg's own page. */
export async function GET(req: NextRequest) {
  // State (session, clock) decides the response, so this route is never prerendered.
  await connection();
  if (await isPublicOAuthClient(req.nextUrl.searchParams.get("client_id") ?? "")) {
    try {
      return await publicAuthorizeGet(req);
    } catch (err) {
      return failureResponse(err);
    }
  }

  try {
    const request = await validateRequest((key) => req.nextUrl.searchParams.get(key));
    if (!(await getCurrentUser())) {
      return loginRedirectTo(`${req.nextUrl.pathname}${req.nextUrl.search}`);
    }
    return NextResponse.redirect(consentUrl(request), 303);
  } catch (err) {
    return failureResponse(err);
  }
}

/** POST /authorize creates a one-time code on approval or returns access_denied. */
export const POST = handle(async (req: NextRequest) => {
  const publicBody = await readCappedText(req.clone(), 32 * 1024);
  const publicForm = new URLSearchParams(publicBody);
  if (publicForm.has("request")) return publicAuthorizePost(publicBody);

  if (new TextEncoder().encode(publicBody).byteLength > 16 * 1024) {
    throw new HttpError(413, "The request body is too large.", "body_too_large");
  }
  try {
    // OAuth consent is a small form-urlencoded POST. Read it through the
    // capped reader so a huge body cannot be buffered in memory.
    const body = await readTextLimited(req, 16 * 1024);
    const form = new URLSearchParams(body);
    const read: Reader = (key) => form.get(key);
    const request = await validateRequest(read);

    const user = await getCurrentUser();
    if (!user) {
      const consent = consentUrl(request);
      return loginRedirectTo(`${consent.pathname}${consent.search}`);
    }

    const decision = read("decision");
    if (decision === "deny") {
      const url = new URL(request.redirectUri);
      url.searchParams.set("error", "access_denied");
      url.searchParams.set("state", request.state);
      return NextResponse.redirect(url, 303);
    }
    if (decision !== "approve") fail("invalid_request");

    const grant = await createGrant({
      clientId: request.client.clientId,
      userId: user.id,
      redirectUri: request.redirectUri,
      scopes: request.scopes,
      codeChallenge: request.codeChallenge,
      codeChallengeMethod: request.codeChallengeMethod,
      sessionToken: readSessionToken(req.cookies) ?? "",
    });
    const url = new URL(grant.redirectUri);
    url.searchParams.set("code", grant.code);
    url.searchParams.set("state", request.state);
    return NextResponse.redirect(url, 303);
  } catch (err) {
    return failureResponse(err);
  }
});
