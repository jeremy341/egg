import { config } from "@/server/config";

/**
 * The field that carries the Turnstile token. It is the name the widget gives its hidden input, so a plain HTML form
 * posts it with no script, and a JSON caller sends the same key.
 */
export const TURNSTILE_FIELD = "cf-turnstile-response";

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TIMEOUT_MS = 5000;
/** Long enough for any token Cloudflare issues; a longer value is refused without a network call. */
export const TURNSTILE_TOKEN_MAX = 4096;

/** True when both Turnstile keys are set. Unset means no check and no outbound call, exactly as before. */
export function botProtectionEnabled(): boolean {
  return Boolean(config().TURNSTILE_SECRET_KEY);
}

/**
 * True when the request may continue. With protection off it is true and makes no network call. With it on, the token
 * must be accepted by Cloudflare's siteverify. Everything else is false: a missing or oversized token, a rejected token,
 * a timeout, a non-2xx reply, or a body that does not parse. The check fails closed.
 */
export async function passesBotCheck(token: unknown, remoteIp: string | null): Promise<boolean> {
  const secret = config().TURNSTILE_SECRET_KEY;
  if (!secret) return true;
  if (typeof token !== "string" || token.length === 0 || token.length > TURNSTILE_TOKEN_MAX) return false;
  try {
    const body = new URLSearchParams({ secret, response: token });
    if (remoteIp) body.set("remoteip", remoteIp);
    const res = await fetch(SITEVERIFY_URL, { method: "POST", body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return false;
    const data: unknown = await res.json();
    return typeof data === "object" && data !== null && (data as { success?: unknown }).success === true;
  } catch (err) {
    // Never log the token or the secret: only the error kind.
    console.warn("bot check verification failed", err instanceof Error ? err.name : "error");
    return false;
  }
}
