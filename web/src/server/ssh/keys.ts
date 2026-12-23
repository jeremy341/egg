import { createHash } from "node:crypto";
import { utils } from "ssh2";

export type GeneratedKey = {
  /** One line, ready to paste into the Nest dashboard's SSH Keys page. */
  publicKey: string;
  /** OpenSSH private key. Seal it before storing. */
  privateKey: string;
  /** SHA256:... fingerprint of the public key. */
  fingerprint: string;
};

/** Fingerprint in the same format `ssh-keygen -l` prints. */
export function fingerprintOfBlob(blob: Buffer): string {
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

export function fingerprintOfPublicKey(publicKeyLine: string): string {
  const parsed = utils.parseKey(publicKeyLine);
  if (parsed instanceof Error) throw parsed;
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  return fingerprintOfBlob(key.getPublicSSH());
}

/** Retry pairs that ssh2 parses as a 31-byte key because it drops a leading zero byte. */
export function generateEd25519Pair(comment?: string): { public: string; private: string } {
  for (;;) {
    const pair = utils.generateKeyPairSync("ed25519", comment ? { comment } : undefined);
    if (!(utils.parseKey(pair.public) instanceof Error) && !(utils.parseKey(pair.private) instanceof Error)) return pair;
  }
}

/** Generate a dedicated key for one server, deploy key, or personal account; never reuse it across
 * users or services so removing it revokes only its own access. */
export function generateServerKey(comment: string): GeneratedKey {
  const pair = generateEd25519Pair(comment);
  return {
    publicKey: pair.public.trim(),
    privateKey: pair.private,
    fingerprint: fingerprintOfPublicKey(pair.public),
  };
}
