import { z } from "zod";

/** Reject backslashes and control characters before resolving the redirect against our own origin. */
export function safeNextPath(raw: unknown, fallback = "/account"): string {
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.startsWith("//")) return fallback;
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return fallback;
  try {
    const base = "https://app.invalid";
    if (new URL(raw, base).origin !== base) return fallback;
  } catch {
    return fallback;
  }
  return raw;
}

/** The only places a sign-in may resume: an authorization request, or its consent screen. */
export function resumableOauthPath(raw: unknown): string | null {
  const path = safeNextPath(raw, "");
  return path.startsWith("/api/oauth/authorize?") || path.startsWith("/oauth/consent?") ? path : null;
}

const oauthCookie = z.object({
  s: z.string().min(1),
  v: z.string().min(1),
  p: z.literal("reauth").optional(),
  n: z.string().optional(),
  /** Hash of the session token that started a reauth; required for reauth by the callback. */
  r: z.string().optional(),
  /** Which provider started this: absent for Hack Club, `oidc` for a generic OpenID Connect provider. */
  k: z.literal("oidc").optional(),
  /** The OpenID Connect nonce the ID token must echo. */
  x: z.string().optional(),
});
export type OauthCookie = z.infer<typeof oauthCookie>;

/** The short-lived sign-in cookie, or null when it is missing a field or has the wrong shape. */
export function parseOauthCookie(raw: string): OauthCookie | null {
  try {
    const parsed = oauthCookie.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
