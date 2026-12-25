/** A stand-in S3 store on 127.0.0.1 that checks each request's signature and keeps objects in memory. */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { signRequest } from "../../../scripts/s3-lib.mjs";

export const FAKE_S3_KEYS = { accessKeyId: "AKIAFAKEEXAMPLEKEY", secretAccessKey: "fake-secret/do+not=log", region: "auto" };

export type FakeS3 = {
  url: string;
  objects: Map<string, Buffer>;
  requests: { method: string; url: string }[];
  /** While set, every request is refused with this status and error code. */
  refuse: { status: number; code: string } | null;
  env(extra?: Record<string, string>): Record<string, string>;
  close(): Promise<void>;
};

/** True when the request as received, sent headers and all, matches its own signature. */
function signedCorrectly(req: IncomingMessage, body: Buffer): boolean {
  const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=[0-9a-f]{64}$/.exec(
    req.headers.authorization ?? "",
  );
  if (!match || match[1] !== FAKE_S3_KEYS.accessKeyId) return false;
  const stamp = String(req.headers["x-amz-date"]);
  const payloadHash = String(req.headers["x-amz-content-sha256"]);
  if (createHash("sha256").update(body).digest("hex") !== payloadHash) return false;
  const extra = match[4].split(";").filter((name) => !["host", "x-amz-content-sha256", "x-amz-date"].includes(name));
  const now = new Date(`${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`);
  const expected = signRequest({
    method: req.method ?? "",
    url: new URL(`http://${req.headers.host}${req.url}`),
    headers: Object.fromEntries(extra.map((name) => [name, String(req.headers[name])])),
    payloadHash,
    ...FAKE_S3_KEYS,
    region: match[3],
    now,
  });
  return expected.authorization === req.headers.authorization;
}

export async function startFakeS3(): Promise<FakeS3> {
  const objects = new Map<string, Buffer>();
  const requests: FakeS3["requests"] = [];
  let origin = "";
  const fake = { refuse: null as FakeS3["refuse"] };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      requests.push({ method: req.method ?? "", url: req.url ?? "" });
      const reply = (status: number, text = "") => {
        res.writeHead(status, { "content-type": "application/xml" });
        res.end(text);
      };
      // A real provider's error page repeats the key and the signed string, so nothing may pass it on.
      const refuse = (status: number, code: string) =>
        reply(status, `<Error><Code>${code}</Code><AWSAccessKeyId>${FAKE_S3_KEYS.accessKeyId}</AWSAccessKeyId><StringToSign>${req.headers.authorization}</StringToSign></Error>`);
      if (fake.refuse) return refuse(fake.refuse.status, fake.refuse.code);
      if (!signedCorrectly(req, body)) return refuse(403, "SignatureDoesNotMatch");

      const url = new URL(req.url ?? "/", origin);
      const [, bucket, ...rest] = url.pathname.split("/").map(decodeURIComponent);
      const key = rest.join("/");
      if (req.method === "PUT") {
        objects.set(`${bucket}/${key}`, body);
        return reply(200);
      }
      if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
        const prefix = `${bucket}/${url.searchParams.get("prefix") ?? ""}`;
        const entries = [...objects]
          .filter(([name]) => name.startsWith(prefix))
          .map(([name, value]) => `<Contents><Key>${name.slice(bucket.length + 1)}</Key><Size>${value.length}</Size><LastModified>2026-12-24T00:00:00.000Z</LastModified></Contents>`);
        return reply(200, `<ListBucketResult><IsTruncated>false</IsTruncated>${entries.join("")}</ListBucketResult>`);
      }
      const object = objects.get(`${bucket}/${key}`);
      if (req.method === "GET" && object) {
        res.writeHead(200, { "content-length": object.length });
        return res.end(object);
      }
      return refuse(404, "NoSuchKey");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url: origin,
    objects,
    requests,
    get refuse() {
      return fake.refuse;
    },
    set refuse(value) {
      fake.refuse = value;
    },
    env: (extra = {}) => ({
      BACKUP_S3_ENDPOINT: origin,
      BACKUP_S3_BUCKET: "backups",
      BACKUP_S3_REGION: FAKE_S3_KEYS.region,
      BACKUP_S3_ACCESS_KEY_ID: FAKE_S3_KEYS.accessKeyId,
      BACKUP_S3_SECRET_ACCESS_KEY: FAKE_S3_KEYS.secretAccessKey,
      BACKUP_S3_PREFIX: "egg",
      ...extra,
    }),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
