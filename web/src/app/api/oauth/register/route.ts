import { z } from "zod";
import { NextResponse, type NextRequest } from "next/server";
import { jsonResponse, readCappedText } from "@/server/api-v1-http";
import { clientIp, enforceRateLimit } from "@/server/rate-limit";
import { OAUTH_SCOPES, registerClient } from "@/server/oauth";
import { registerClient as registerPublicClient } from "@/server/auth/oauth-server";
import { authed, handle, HttpError, readJson } from "@/server/http";

// The client secret is displayed exactly once (only its hash is stored), so
// intermediaries must never keep a copy of this response.
const NO_STORE = { "Cache-Control": "no-store" };

/**
 * RFC 7591 dynamic client registration. The signed-in user owns the client, so
 * it appears in their settings and can be revoked from there.
 */
const registerBody = z
  .object({
    name: z.string().trim().min(1, "Give the client a name").max(80),
    redirectUris: z
      .array(z.string().url("Each redirect URI must be an absolute URL"))
      .min(1, "At least one redirect URI is required")
      .refine((uris) => new Set(uris).size === uris.length, "Redirect URIs must be unique"),
    scopes: z
      .array(z.enum(OAUTH_SCOPES))
      .min(1, "At least one scope is required")
      .refine((scopes) => new Set(scopes).size === scopes.length, "Scopes must be unique"),
  })
  .strict();

const registerOwnedClient = handle(async (req) => {
  const user = await authed();
  const input = await readJson(req, registerBody);
  const client = await registerClient({ userId: user.id, ...input });

  return NextResponse.json(
    {
      client_id: client.clientId,
      client_secret: client.clientSecret,
      name: client.name,
      redirect_uris: client.redirectUris,
      scopes: client.scopes,
      client_id_issued_at: Math.floor(new Date(client.createdAt).getTime() / 1000),
      client_secret_expires_at: 0,
      token_endpoint_auth_method: "client_secret_post",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
    { status: 201, headers: NO_STORE }
  );
});

async function registerPublic(req: NextRequest) {
  const ip = clientIp(req.headers);
  if (ip) enforceRateLimit("signIn", ip);
  else enforceRateLimit("clientRegistration", "unknown");

  const text = (await readCappedText(req, 16 * 1024)).trim();
  if (text === "") throw new HttpError(400, "Send a JSON registration document.", "bad_json");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new HttpError(400, "The registration document must be JSON.", "bad_json");
  }
  return jsonResponse(await registerPublicClient(raw), 201);
}

function isPublicRegistration(raw: unknown): boolean {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
  return "client_name" in raw || "redirect_uris" in raw;
}

export const POST = handle(
  async (req: NextRequest, context: unknown) => {
    const preview = await readCappedText(req.clone(), 16 * 1024);
    let raw: unknown;
    try {
      raw = JSON.parse(preview);
    } catch {
      raw = null;
    }
    return isPublicRegistration(raw) ? registerPublic(req) : registerOwnedClient(req, context);
  },
  // RFC 7591 public registration has no session cookie and is callable by a
  // native client. The account-owned branch below still applies origin checks.
  { skipOriginCheck: true }
);

export const GET = handle(
  async () => {
    throw new HttpError(405, "This endpoint only accepts POST.", "method_not_allowed", { Allow: "POST" });
  },
  { skipOriginCheck: true }
);
