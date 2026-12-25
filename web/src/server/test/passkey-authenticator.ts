import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

/**
 * A software authenticator for tests: a real P-256 key that answers registration and sign-in challenges the
 * way a browser would report them, so the server's signature, origin, relying-party and counter checks all run.
 */

const UP = 0x01;
const UV = 0x04;
const BE = 0x08;
const BS = 0x10;
const AT = 0x40;

export type Forgery = {
  origin?: string;
  rpId?: string;
  userVerified?: boolean;
  /** The signature counter to report. Defaults to one more than last time. */
  counter?: number;
  userHandle?: string | null;
};

const b64 = (value: Buffer | string) => Buffer.from(value).toString("base64url");
const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest();

export function virtualAuthenticator(options: { synced?: boolean } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const rawId = randomBytes(32);
  const id = b64(rawId);
  let counter = 0;
  let handle = "";

  const clientData = (type: string, challenge: string, origin: string) =>
    Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));

  function authData(forgery: Forgery, count: number, extraFlags: number, attested?: Buffer) {
    const flags =
      UP | (forgery.userVerified === false ? 0 : UV) | (options.synced ? BE | BS : 0) | extraFlags;
    const counted = Buffer.alloc(4);
    counted.writeUInt32BE(count);
    return Buffer.concat([sha256(forgery.rpId ?? "localhost"), Buffer.from([flags]), counted, attested ?? Buffer.alloc(0)]);
  }

  return {
    id,
    register(request: { challenge: string; user: { id: string } }, forgery: Forgery = {}) {
      handle = request.user.id;
      const cose = isoCBOR.encode(
        new Map<number, number | Uint8Array>([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, new Uint8Array(Buffer.from(jwk.x!, "base64url"))],
          [-3, new Uint8Array(Buffer.from(jwk.y!, "base64url"))],
        ])
      );
      const length = Buffer.alloc(2);
      length.writeUInt16BE(rawId.length);
      const attested = Buffer.concat([Buffer.alloc(16), length, rawId, Buffer.from(cose)]);
      const data = authData(forgery, forgery.counter ?? 0, AT, attested);
      const attestationObject = isoCBOR.encode(
        new Map<string, string | Uint8Array | Map<string, never>>([
          ["fmt", "none"],
          ["attStmt", new Map<string, never>()],
          ["authData", new Uint8Array(data)],
        ])
      );
      return {
        id,
        rawId: id,
        type: "public-key" as const,
        clientExtensionResults: {},
        response: {
          clientDataJSON: b64(clientData("webauthn.create", request.challenge, forgery.origin ?? "http://localhost:3000")),
          attestationObject: b64(Buffer.from(attestationObject)),
          transports: ["internal"],
        },
      };
    },
    authenticate(request: { challenge: string }, forgery: Forgery = {}) {
      if (!options.synced) counter = forgery.counter ?? counter + 1;
      const reported = forgery.counter ?? (options.synced ? 0 : counter);
      const data = authData(forgery, reported, 0);
      const client = clientData("webauthn.get", request.challenge, forgery.origin ?? "http://localhost:3000");
      return {
        id,
        rawId: id,
        type: "public-key" as const,
        clientExtensionResults: {},
        response: {
          clientDataJSON: b64(client),
          authenticatorData: b64(data),
          signature: b64(sign("sha256", Buffer.concat([data, sha256(client)]), privateKey)),
          userHandle: forgery.userHandle === undefined ? handle : forgery.userHandle,
        },
      };
    },
  };
}
