import { isIP } from "node:net";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { and, asc, count, eq, lt } from "drizzle-orm";
import { z } from "zod";
import { audit } from "@/server/audit";
import { localCredential } from "@/server/auth/local-credential";
import { oauthCookieName, oauthCookieOptions } from "@/server/auth/oauth-cookie";
import { hasOtherSignIn, passwordCredential, signInEnvironment } from "@/server/auth/password-signin";
import type { SessionUser } from "@/server/auth/session";
import { config, localModeEnabled } from "@/server/config";
import { newId, randomToken, sha256Hex } from "@/server/crypto";
import { getDb, schema, withLockRetry } from "@/server/db";
import { HttpError, notFound } from "@/server/http";
import { emitSecurityEvent } from "@/server/security-events";

/**
 * Passkey (WebAuthn) sign-in. `@simplewebauthn/server` does the protocol and signature checks; this module
 * owns the challenges, the stored credentials and the account rules. Every passkey needs user verification
 * (a PIN or biometric), because one passkey is enough to sign in.
 */

export const PASSKEY_CHALLENGE_MS = 5 * 60 * 1000;
export const PASSKEY_NAME_MAX = 60;
export const MAX_PASSKEYS_PER_USER = 20;

/**
 * Signature algorithms offered for a new passkey, as COSE numbers: EdDSA, ES256 and RS256. They are named
 * here because the library's own list follows the running Node version (it adds post-quantum keys where it
 * can), and a passkey has to keep verifying when the server runs on another supported version.
 */
export const PASSKEY_ALGORITHMS = [-8, -7, -257];

/** One answer for every refused passkey, so the response never says which check failed. */
export const PASSKEY_FAILED = "That passkey could not be verified. Try again, or use another way to sign in.";
export const PASSKEY_EXPIRED = "That took too long, or came from another browser. Try again.";

export type RelyingParty = { rpID: string; origin: string };

/**
 * Passkeys are tied to the host name in APP_URL. Browsers only allow them on a domain name over HTTPS, or on
 * localhost, so an install reached by IP address or plain HTTP has none.
 */
export function relyingParty(): RelyingParty | null {
  let url: URL;
  try {
    url = new URL(config().APP_URL);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (isIP(host.replace(/^\[|\]$/g, ""))) return null;
  const loopbackName = host === "localhost" || host.endsWith(".localhost");
  if (url.protocol !== "https:" && !loopbackName) return null;
  return { rpID: host, origin: url.origin };
}

export function passkeysAvailable(): boolean {
  return relyingParty() !== null;
}

function requireRelyingParty(): RelyingParty {
  const rp = relyingParty();
  if (!rp) throw new HttpError(404, "Passkeys are not available on this instance.", "passkeys_unavailable");
  return rp;
}

/** The cookie that ties a challenge to the browser that asked for it. */
export function passkeyCookieName(): string {
  return oauthCookieName("egg_passkey");
}

export function passkeyCookieOptions() {
  return { ...oauthCookieOptions(), sameSite: "strict" as const, maxAge: PASSKEY_CHALLENGE_MS / 1000 };
}

// ------------------------------------------------------------- challenges

type Purpose = "register" | "login" | "reauth";
type Binding = { userId?: string; sessionToken?: string };

/** Store a challenge and return the handle for the browser's cookie. Expired rows are swept on the way. */
async function storeChallenge(purpose: Purpose, challenge: string, binding: Binding): Promise<string> {
  const db = await getDb();
  const now = Date.now();
  const handle = randomToken(32);
  await db.delete(schema.passkeyChallenges).where(lt(schema.passkeyChallenges.expiresAt, new Date(now)));
  await db.insert(schema.passkeyChallenges).values({
    id: sha256Hex(handle),
    purpose,
    challenge,
    userId: binding.userId ?? null,
    sessionHash: binding.sessionToken ? sha256Hex(binding.sessionToken) : null,
    expiresAt: new Date(now + PASSKEY_CHALLENGE_MS),
  });
  return handle;
}

/** Spend a challenge. The row is deleted before anything is checked, so it can never be used twice. */
export async function takeChallenge(
  handle: string | undefined,
  purpose: Purpose,
  binding: Binding = {},
  now = Date.now()
): Promise<string> {
  const expired = () => new HttpError(400, PASSKEY_EXPIRED, "passkey_expired");
  if (!handle || handle.length > 100) throw expired();
  const db = await getDb();
  const [row] = await withLockRetry(() =>
    db
      .delete(schema.passkeyChallenges)
      .where(and(eq(schema.passkeyChallenges.id, sha256Hex(handle)), eq(schema.passkeyChallenges.purpose, purpose)))
      .returning()
  );
  const sessionHash = binding.sessionToken ? sha256Hex(binding.sessionToken) : null;
  if (!row || row.expiresAt.getTime() <= now) throw expired();
  if (row.userId !== (binding.userId ?? null) || row.sessionHash !== sessionHash) throw expired();
  return row.challenge;
}

// ------------------------------------------------------------- responses

const base64url = z.string().regex(/^[A-Za-z0-9_-]+$/);
const transports = z.array(z.string().max(32)).max(8).optional();
const credentialFields = {
  id: base64url.max(1400),
  rawId: base64url.max(1400),
  type: z.literal("public-key"),
  clientExtensionResults: z.record(z.string(), z.unknown()),
  authenticatorAttachment: z.string().max(32).nullish(),
};

/** Shape and size only; the library checks the contents. */
export const registrationResponse = z.object({
  ...credentialFields,
  response: z.object({
    clientDataJSON: base64url.max(4096),
    attestationObject: base64url.max(16_384),
    authenticatorData: base64url.max(8192).optional(),
    publicKey: base64url.max(8192).optional(),
    publicKeyAlgorithm: z.number().int().optional(),
    transports,
  }),
});

export const authenticationResponse = z.object({
  ...credentialFields,
  response: z.object({
    clientDataJSON: base64url.max(4096),
    authenticatorData: base64url.max(8192),
    signature: base64url.max(2048),
    userHandle: base64url.max(128).nullish(),
  }),
});

const passkeyName = z
  .string()
  .trim()
  .min(1, "Give the passkey a name.")
  .max(PASSKEY_NAME_MAX, `Use no more than ${PASSKEY_NAME_MAX} characters.`);
export const newPasskeyInput = z.object({ name: passkeyName, response: registrationResponse });
export const renamePasskeyInput = z.object({ name: passkeyName });

function storedTransports(value: string): string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed.filter((item): item is string => typeof item === "string");
    }
  } catch {
    // Transports are only a hint for the browser.
  }
  return undefined;
}

/** WebAuthn's user handle: the account id's bytes, which hold nothing personal. */
function userHandle(userId: string): string {
  return Buffer.from(userId, "utf8").toString("base64url");
}

async function credentialsOf(userId: string) {
  const db = await getDb();
  const rows = await db
    .select({ id: schema.passkeys.credentialId, transports: schema.passkeys.transports })
    .from(schema.passkeys)
    .where(eq(schema.passkeys.userId, userId));
  return rows.map((row) => ({ id: row.id, transports: storedTransports(row.transports) }));
}

export async function hasPasskey(userId: string): Promise<boolean> {
  return (await credentialsOf(userId)).length > 0;
}

// ------------------------------------------------------------- adding

export async function startRegistration(user: SessionUser, sessionToken: string) {
  const { rpID } = requireRelyingParty();
  const existing = await credentialsOf(user.id);
  if (existing.length >= MAX_PASSKEYS_PER_USER) throw tooManyPasskeys();
  const options = await generateRegistrationOptions({
    rpName: "Egg",
    rpID,
    userID: new TextEncoder().encode(user.id),
    userName: user.email ?? user.name,
    userDisplayName: user.name,
    attestationType: "none",
    excludeCredentials: existing,
    supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
    // A discoverable credential lets the login page sign in without asking who you are first.
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  const handle = await storeChallenge("register", options.challenge, { userId: user.id, sessionToken });
  return { options, handle };
}

function tooManyPasskeys() {
  return new HttpError(
    409,
    `An account can have ${MAX_PASSKEYS_PER_USER} passkeys. Remove one you no longer use first.`,
    "conflict"
  );
}

export async function finishRegistration(
  user: SessionUser,
  sessionToken: string,
  handle: string | undefined,
  input: z.infer<typeof newPasskeyInput>
) {
  const { rpID, origin } = requireRelyingParty();
  const expectedChallenge = await takeChallenge(handle, "register", { userId: user.id, sessionToken });
  const refused = () => new HttpError(400, "That passkey could not be added. Try again.", "passkey_failed");
  let result;
  try {
    result = await verifyRegistrationResponse({
      response: input.response as RegistrationResponseJSON,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
      supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
    });
  } catch {
    throw refused();
  }
  if (!result.verified) throw refused();
  const { credential, credentialBackedUp } = result.registrationInfo;
  const db = await getDb();
  const id = newId();
  const createdAt = new Date();
  await withLockRetry(() =>
    db.transaction(async (tx) => {
      const [{ held }] = await tx
        .select({ held: count() })
        .from(schema.passkeys)
        .where(eq(schema.passkeys.userId, user.id));
      if (held >= MAX_PASSKEYS_PER_USER) throw tooManyPasskeys();
      const inserted = await tx
        .insert(schema.passkeys)
        .values({
          id,
          userId: user.id,
          credentialId: credential.id,
          publicKey: Buffer.from(credential.publicKey).toString("base64url"),
          counter: credential.counter,
          transports: JSON.stringify(credential.transports ?? []),
          backedUp: credentialBackedUp,
          name: input.name,
          createdAt,
        })
        .onConflictDoNothing()
        .returning({ id: schema.passkeys.id });
      if (inserted.length === 0) throw new HttpError(409, "That passkey is already added.", "conflict");
    })
  );
  await audit(user.id, "account.passkey_add", null, { name: input.name });
  emitSecurityEvent({ type: "account.passkey_added", userId: user.id });
  return { id, name: input.name, createdAt, lastUsedAt: null, backedUp: credentialBackedUp };
}

// ------------------------------------------------------------- using

/** Options for the login page. No account is named, so the browser offers whatever passkeys it holds. */
export async function startSignIn() {
  const { rpID } = requireRelyingParty();
  const options = await generateAuthenticationOptions({ rpID, userVerification: "required" });
  const handle = await storeChallenge("login", options.challenge, {});
  return { options, handle };
}

/** Options to confirm the signed-in account again, limited to its own passkeys. */
export async function startReauth(user: SessionUser, sessionToken: string) {
  const { rpID } = requireRelyingParty();
  const allowCredentials = await credentialsOf(user.id);
  if (allowCredentials.length === 0) throw notFound("This account has no passkey.");
  const options = await generateAuthenticationOptions({ rpID, allowCredentials, userVerification: "required" });
  const handle = await storeChallenge("reauth", options.challenge, { userId: user.id, sessionToken });
  return { options, handle };
}

/**
 * Check a signed challenge against the stored credential and record the use. With `ownerId` only that
 * account's passkeys count. Returns the passkey and its account, or null for every kind of refusal.
 */
export async function verifyAssertion(
  response: z.infer<typeof authenticationResponse>,
  expectedChallenge: string,
  ownerId?: string
): Promise<{ id: string; userId: string } | null> {
  const { rpID, origin } = requireRelyingParty();
  const db = await getDb();
  const passkey = await db
    .select()
    .from(schema.passkeys)
    .where(and(
      eq(schema.passkeys.credentialId, response.id),
      ...(ownerId ? [eq(schema.passkeys.userId, ownerId)] : []),
    ))
    .get();
  if (!passkey) return null;
  // A sign-in without a named account must carry the handle, and it must be the owner's.
  const claimed = response.response.userHandle;
  if (claimed ? claimed !== userHandle(passkey.userId) : !ownerId) return null;

  let result;
  try {
    result = await verifyAuthenticationResponse({
      response: response as AuthenticationResponseJSON,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
      credential: {
        id: passkey.credentialId,
        publicKey: new Uint8Array(Buffer.from(passkey.publicKey, "base64url")),
        // The library refuses a counter that does not move past this one, which catches a copied key.
        counter: passkey.counter,
        transports: storedTransports(passkey.transports),
      },
    });
  } catch {
    return null;
  }
  if (!result.verified) return null;
  // Compare-and-set: a removal or a second use that landed during the check wins.
  const updated = await withLockRetry(() =>
    db
      .update(schema.passkeys)
      .set({
        counter: result.authenticationInfo.newCounter,
        backedUp: result.authenticationInfo.credentialBackedUp,
        lastUsedAt: new Date(),
      })
      .where(and(eq(schema.passkeys.id, passkey.id), eq(schema.passkeys.counter, passkey.counter)))
      .returning({ id: schema.passkeys.id })
  );
  return updated.length === 1 ? { id: passkey.id, userId: passkey.userId } : null;
}

export async function stillHeld(userId: string, id: string): Promise<boolean> {
  const db = await getDb();
  const row = await db
    .select({ id: schema.passkeys.id })
    .from(schema.passkeys)
    .where(and(eq(schema.passkeys.id, id), eq(schema.passkeys.userId, userId)))
    .get();
  return row !== undefined;
}

// ------------------------------------------------------------- managing

export async function listPasskeys(userId: string) {
  const db = await getDb();
  return db
    .select({
      id: schema.passkeys.id,
      name: schema.passkeys.name,
      createdAt: schema.passkeys.createdAt,
      lastUsedAt: schema.passkeys.lastUsedAt,
      backedUp: schema.passkeys.backedUp,
    })
    .from(schema.passkeys)
    .where(eq(schema.passkeys.userId, userId))
    .orderBy(asc(schema.passkeys.createdAt), asc(schema.passkeys.id));
}

export async function renamePasskey(userId: string, id: string, name: string) {
  const db = await getDb();
  const renamed = await db
    .update(schema.passkeys)
    .set({ name })
    .where(and(eq(schema.passkeys.id, id), eq(schema.passkeys.userId, userId)))
    .returning({ id: schema.passkeys.id });
  if (renamed.length === 0) throw notFound("Passkey not found");
  await audit(userId, "account.passkey_rename", null, { name });
}

/** A password reset ends every passkey too: whoever had the account may have added their own. */
export async function removeAllPasskeys(userId: string): Promise<void> {
  const db = await getDb();
  const removed = await db.delete(schema.passkeys).where(eq(schema.passkeys.userId, userId)).returning({ id: schema.passkeys.id });
  if (removed.length === 0) return;
  await audit(userId, "account.passkey_remove", null, { count: removed.length, reason: "password_reset" });
  emitSecurityEvent({ type: "account.passkey_removed", userId });
}

/** Whether the account could still sign in with no passkey at all. */
async function hasSignInWithoutPasskey(user: SessionUser): Promise<boolean> {
  if (user.hackClubId.startsWith("local:")) return localModeEnabled() && (await localCredential()) !== undefined;
  if (await passwordCredential(user.id)) return true;
  return hasOtherSignIn(user, signInEnvironment());
}

export async function removePasskey(user: SessionUser, id: string) {
  const otherWayIn = await hasSignInWithoutPasskey(user);
  const db = await getDb();
  const name = await withLockRetry(() =>
    db.transaction(async (tx) => {
      const held = await tx
        .select({ id: schema.passkeys.id, name: schema.passkeys.name })
        .from(schema.passkeys)
        .where(eq(schema.passkeys.userId, user.id));
      const target = held.find((row) => row.id === id);
      if (!target) throw notFound("Passkey not found");
      if (held.length === 1 && !otherWayIn) {
        throw new HttpError(409, "This is the only way you can sign in, so it cannot be removed.", "no_other_sign_in");
      }
      await tx.delete(schema.passkeys).where(eq(schema.passkeys.id, id));
      return target.name;
    })
  );
  await audit(user.id, "account.passkey_remove", null, { name });
  emitSecurityEvent({ type: "account.passkey_removed", userId: user.id });
}
