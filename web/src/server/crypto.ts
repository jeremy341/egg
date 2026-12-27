import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { config } from "@/server/config";

/** AES-256-GCM sealing for stored secrets; row/purpose context is authenticated to prevent moving ciphertext. */

const VERSION = "v1";

function key(): Buffer {
  const derived = hkdfSync(
    "sha256",
    Buffer.from(config().APP_SECRET, "utf8"),
    Buffer.from("nest-deploy-salt"),
    Buffer.from("nest-deploy secrets v1"),
    32
  );
  return Buffer.from(derived);
}

export function seal(plaintext: string, context: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(Buffer.from(context, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv, tag, ct].map((p) => (typeof p === "string" ? p : p.toString("base64url"))).join(".");
}

export function open(sealed: string, context: string): string {
  const [version, iv, tag, ct] = sealed.split(".");
  // An empty ciphertext base64-decodes to the empty string, which is the
  // legitimate sealing of "" (GCM appends no padding); only a missing
  // segment means the value has the wrong shape.
  if (version !== VERSION || !iv || !tag || ct === undefined) {
    throw new Error("Unrecognised sealed value");
  }
  // Without authTagLength, Node also accepts a tag cut down to 4 bytes, which is far easier to forge.
  const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64url"), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(context, "utf8"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(ct, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

export function newId(): string {
  return randomUUID();
}

/** A URL-safe random token, for session cookies and OAuth state. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Purpose-keyed HMAC for correlating values without storing them; digests from different purposes do not match. */
export function keyedDigestHex(purpose: string, value: string): string {
  const subkey = hkdfSync(
    "sha256",
    Buffer.from(config().APP_SECRET, "utf8"),
    Buffer.from("nest-deploy-salt"),
    Buffer.from(`nest-deploy digest ${purpose}`),
    32
  );
  return createHmac("sha256", Buffer.from(subkey)).update(value, "utf8").digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
