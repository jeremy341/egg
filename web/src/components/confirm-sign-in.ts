import { apiErrorCode } from "@/components/api";

/**
 * When the server wants a fresh sign-in for a change, send the person to confirm and then back to `next`.
 * Returns whether it did, so the caller can stop there.
 */
export function sentToConfirmSignIn(err: unknown, next: string): boolean {
  if (apiErrorCode(err) !== "reauth_required") return false;
  window.location.assign(`/api/auth/reauth?next=${encodeURIComponent(next)}`);
  return true;
}
