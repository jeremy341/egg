import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import { api } from "@/components/api";

/** The browser half of passkeys: ask the server for a challenge, have the device sign it, send it back. */

function requireSupport() {
  if (!browserSupportsWebAuthn()) throw new Error("This browser does not support passkeys.");
}

/** Sign in from the login page. Returns where to go next. */
export async function signInWithPasskey(): Promise<string> {
  requireSupport();
  const options = await api<PublicKeyCredentialRequestOptionsJSON>("/api/auth/passkey/options", { method: "POST" });
  const response = await startAuthentication({ optionsJSON: options });
  return (await api<{ next: string }>("/api/auth/passkey/verify", { body: { response } })).next;
}

/** Confirm the signed-in account again. Returns where to go next. */
export async function confirmWithPasskey(next: string): Promise<string> {
  requireSupport();
  const options = await api<PublicKeyCredentialRequestOptionsJSON>("/api/auth/passkey/reauth/options", {
    method: "POST",
  });
  const response = await startAuthentication({ optionsJSON: options });
  return (await api<{ next: string }>("/api/auth/passkey/reauth/verify", { body: { response, next } })).next;
}

export async function createPasskey(name: string): Promise<void> {
  requireSupport();
  const options = await api<PublicKeyCredentialCreationOptionsJSON>("/api/account/passkeys/options", {
    method: "POST",
  });
  const response = await startRegistration({ optionsJSON: options });
  await api("/api/account/passkeys", { body: { name, response } });
}

/** The browser's own errors are not written for people; the server's are. */
export function passkeyErrorMessage(err: unknown, fallback: string): string {
  const name = err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "AbortError") {
    return "Nothing was confirmed. The request was cancelled or timed out.";
  }
  if (name === "InvalidStateError") return "This device already has a passkey for this account.";
  if (name === "SecurityError") return "Passkeys do not work at this web address. Open Egg at its usual address.";
  return err instanceof Error && err.message ? err.message : fallback;
}
