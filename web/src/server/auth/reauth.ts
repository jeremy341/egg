import { passwordCredential } from "@/server/auth/password-signin";
import type { SessionUser } from "@/server/auth/session";
import { config, emailCodeSigninEnabled, hackClubConfigured, oidcConfigured } from "@/server/config";

/**
 * How an account confirms its sign-in with its own method: a form on the confirmation page, a trip to its
 * provider, the development shortcut, or not at all. A passkey is offered alongside this, never instead of it.
 */
export type ReauthMethod = "page" | "oidc" | "hackclub" | "dev" | "none";

export async function reauthMethod(user: SessionUser): Promise<ReauthMethod> {
  const id = user.hackClubId;
  if (id.startsWith("pw:") || id.startsWith("local:")) return "page";
  const password = async (): Promise<ReauthMethod> => ((await passwordCredential(user.id)) ? "page" : "none");
  // The confirmation page offers the code (when email sign-in is set up here) and the password (when one is on).
  if (id.startsWith("em:")) return emailCodeSigninEnabled() ? "page" : password();
  if (id.startsWith("oidc:")) return oidcConfigured() ? "oidc" : password();
  if (hackClubConfigured()) return "hackclub";
  // Development sign-in has no outside provider to confirm, so it remains skipped outside production.
  if (config().DEV_LOGIN && process.env.NODE_ENV !== "production") return "dev";
  return password();
}
