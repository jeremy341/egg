import { createGrant, exchangeCode, exchangeRefreshToken, pkceChallenge, registerClient } from "@/server/oauth";

/** One approved app for a user: live access and refresh tokens. */
export async function plantGrant(userId: string) {
  const redirectUri = "http://127.0.0.1:3000/callback";
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const client = await registerClient({ userId, name: "Planted app", redirectUris: [redirectUri], scopes: ["mcp:exec"] });
  const { code } = await createGrant({
    clientId: client.clientId,
    userId,
    redirectUri,
    scopes: ["mcp:exec"],
    codeChallenge: pkceChallenge(verifier),
  });
  const tokens = await exchangeCode({ code, clientId: client.clientId, redirectUri, codeVerifier: verifier });
  return { ...tokens, refresh: () => exchangeRefreshToken({ refreshToken: tokens.refresh_token, clientId: client.clientId }) };
}
