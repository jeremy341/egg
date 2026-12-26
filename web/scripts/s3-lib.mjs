// @ts-check
/**
 * A small client for S3-compatible storage (AWS S3, R2, B2, MinIO and others), with AWS Signature
 * Version 4 done by hand so Egg needs no SDK. Used by the app's scheduled backups and by
 * scripts/backup-s3.mjs, so it uses only Node's own modules.
 *
 * Nothing here ever puts a key, a signature or a request header in an error. A provider's error page
 * can echo the access key and the string that was signed, so only its short error code is read.
 */
import { createHash, createHmac } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, stat, unlink } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { pipeline } from "node:stream/promises";

/**
 * @typedef {{ endpoint: URL, bucket: string, region: string, accessKeyId: string, secretAccessKey: string, prefix: string }} S3Config
 * @typedef {{ ok: true, config: S3Config } | { ok: false, problem: string }} S3Settings
 * @typedef {{ key: string, size: number, modified: string }} S3Object
 */

/** Every setting this module reads. */
export const S3_ENV_NAMES = [
  "BACKUP_S3_ENDPOINT",
  "BACKUP_S3_BUCKET",
  "BACKUP_S3_REGION",
  "BACKUP_S3_ACCESS_KEY_ID",
  "BACKUP_S3_SECRET_ACCESS_KEY",
  "BACKUP_S3_PREFIX",
];

/** Setting any of these means off-server copies are wanted, so a missing one is a mistake to report. */
const REQUIRED = ["BACKUP_S3_ENDPOINT", "BACKUP_S3_BUCKET", "BACKUP_S3_ACCESS_KEY_ID", "BACKUP_S3_SECRET_ACCESS_KEY"];

/** A single PUT, which is all this module does, is limited to 5 GiB by S3. */
const MAX_PUT_BYTES = 5 * 1024 * 1024 * 1024;
const IDLE_TIMEOUT_MS = 60_000;
const TRANSFER_TIMEOUT_MS = 15 * 60_000;
const EMPTY_SHA256 = createHash("sha256").digest("hex");

export class S3Error extends Error {
  /** @param {string} message @param {number} [status] @param {string} [code] */
  constructor(message, status, code) {
    super(message);
    this.name = "S3Error";
    this.status = status;
    this.code = code;
  }
}

/** @param {string} host */
function loopback(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || (isIP(h) === 4 && h.startsWith("127."));
}

/**
 * Read the settings from an environment. Null means off-server copies are not set up. Problems name
 * the setting at fault and never repeat its value.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {S3Settings | null}
 */
export function readS3Config(env) {
  /** @param {string} name */
  const value = (name) => String(env[name] ?? "").trim();
  if (!REQUIRED.some((name) => value(name))) return null;
  const missing = REQUIRED.filter((name) => !value(name));
  if (missing.length) return { ok: false, problem: `Not set: ${missing.join(", ")}` };

  let endpoint;
  try {
    endpoint = new URL(value("BACKUP_S3_ENDPOINT"));
  } catch {
    return { ok: false, problem: "BACKUP_S3_ENDPOINT is not a web address" };
  }
  if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") {
    return { ok: false, problem: "BACKUP_S3_ENDPOINT must start with https://" };
  }
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    return { ok: false, problem: "BACKUP_S3_ENDPOINT must be an address only, without a name, password or query" };
  }
  if (endpoint.protocol === "http:" && !loopback(endpoint.hostname)) {
    return { ok: false, problem: "BACKUP_S3_ENDPOINT must use https://. http:// is accepted only for localhost" };
  }

  const bucket = value("BACKUP_S3_BUCKET");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,254}$/.test(bucket)) return { ok: false, problem: "BACKUP_S3_BUCKET is not a bucket name" };
  const region = value("BACKUP_S3_REGION") || "us-east-1";
  if (!/^[A-Za-z0-9-]{1,64}$/.test(region)) return { ok: false, problem: "BACKUP_S3_REGION is not a region name" };
  const accessKeyId = value("BACKUP_S3_ACCESS_KEY_ID");
  if (/[\s/]/.test(accessKeyId)) return { ok: false, problem: "BACKUP_S3_ACCESS_KEY_ID cannot contain spaces or slashes" };

  const prefix = value("BACKUP_S3_PREFIX").replace(/^\/+|\/+$/g, "");
  if (prefix && prefix.split("/").some((part) => part === "" || part === "." || part === "..")) {
    return { ok: false, problem: "BACKUP_S3_PREFIX cannot contain empty, . or .. folders" };
  }

  return {
    ok: true,
    config: {
      endpoint,
      bucket,
      region,
      accessKeyId,
      secretAccessKey: value("BACKUP_S3_SECRET_ACCESS_KEY"),
      prefix: prefix ? `${prefix}/` : "",
    },
  };
}

/** Where copies go, for people to read: no keys, no scheme. @param {S3Config} config */
export function describeTarget(config) {
  const base = config.endpoint.pathname.replace(/\/+$/, "");
  return `${config.endpoint.host}${base}/${config.bucket}/${config.prefix}`.replace(/\/$/, "");
}

/** RFC 3986 encoding, as the signature requires. @param {string} text */
function encode(text) {
  return encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** @param {S3Config} config @param {string} key @param {Record<string, string>} [query] */
function objectUrl(config, key, query) {
  const base = config.endpoint.pathname.replace(/\/+$/, "");
  const path = `${base}/${encode(config.bucket)}${key ? `/${key.split("/").map(encode).join("/")}` : ""}`;
  const search = query
    ? Object.entries(query)
        .map(([name, v]) => [encode(name), encode(v)])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, v]) => `${name}=${v}`)
        .join("&")
    : "";
  return new URL(`${config.endpoint.origin}${path}${search ? `?${search}` : ""}`);
}

/** @param {string | Buffer} key @param {string} data */
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
/** @param {string} data */
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/**
 * AWS Signature Version 4 for S3. `url` must already carry an encoded path and a sorted, encoded
 * query. Returns every header to send, including `authorization`.
 *
 * @param {{ method: string, url: URL, headers?: Record<string, string>, payloadHash: string,
 *   accessKeyId: string, secretAccessKey: string, region: string, now: Date }} input
 * @returns {Record<string, string>}
 */
export function signRequest({ method, url, headers = {}, payloadHash, accessKeyId, secretAccessKey, region, now }) {
  const stamp = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = stamp.slice(0, 8);
  /** @type {Record<string, string>} */
  const all = { host: url.host, "x-amz-content-sha256": payloadHash, "x-amz-date": stamp };
  for (const [name, v] of Object.entries(headers)) all[name.toLowerCase()] = v.trim().replace(/\s+/g, " ");
  const names = Object.keys(all).sort();
  const canonical = [
    method,
    url.pathname,
    url.search.slice(1),
    ...names.map((name) => `${name}:${all[name]}`),
    "",
    names.join(";"),
    payloadHash,
  ].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), "s3"), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  return {
    ...all,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
}

/** @param {unknown} err */
function networkError(err) {
  const code = /** @type {{ code?: unknown, name?: unknown }} */ (err ?? {}).code;
  if (code === "ABORT_ERR" || code === "ETIMEDOUT") return new S3Error("The S3 endpoint did not answer in time", undefined, "ETIMEDOUT");
  const known = typeof code === "string" && /^[A-Z0-9_]{3,64}$/.test(code) ? code : "network error";
  return new S3Error(`Could not reach the S3 endpoint (${known})`, undefined, known);
}

/**
 * One signed request. Resolves with the response once its headers arrive; an early refusal wins over
 * the broken pipe it causes while the body is still being sent.
 *
 * @param {S3Config} config
 * @param {{ method: string, url: URL, payloadHash: string, headers?: Record<string, string>, length?: number,
 *   file?: string, now: Date, timeoutMs: number }} input
 * @returns {Promise<import("node:http").IncomingMessage>}
 */
function send(config, { method, url, payloadHash, headers, length, file, now, timeoutMs }) {
  const signed = signRequest({
    method,
    url,
    headers,
    payloadHash,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    region: config.region,
    now,
  });
  if (length !== undefined) signed["content-length"] = String(length);
  return new Promise((resolve, reject) => {
    let answered = false;
    /** @type {import("node:fs").ReadStream | null} */
    let source = null;
    const transport = url.protocol === "http:" ? http : https;
    const request = transport.request(url, { method, headers: signed, agent: false, signal: AbortSignal.timeout(timeoutMs) });
    request.setTimeout(IDLE_TIMEOUT_MS, () => request.destroy(Object.assign(new Error("idle"), { code: "ETIMEDOUT" })));
    request.on("response", (response) => {
      answered = true;
      if ((response.statusCode ?? 0) >= 300) {
        // Stop sending a body nobody will take, and drop the connection once the reason is read.
        source?.destroy();
        response.once("end", () => request.destroy());
      }
      resolve(response);
    });
    request.on("error", (err) => {
      source?.destroy();
      if (!answered) reject(networkError(err));
    });
    if (file) {
      source = createReadStream(file);
      source.on("error", (err) => request.destroy(err));
      source.pipe(request);
    } else {
      request.end();
    }
  });
}

/** The first `limit` characters of a response. @param {import("node:http").IncomingMessage} response */
async function readText(response, limit = 4 * 1024 * 1024) {
  let text = "";
  response.setEncoding("utf8");
  for await (const chunk of response) {
    text += chunk;
    if (text.length >= limit) break;
  }
  return text.slice(0, limit);
}

/** @param {import("node:http").IncomingMessage} response */
async function refusal(response) {
  const status = response.statusCode ?? 0;
  const body = await readText(response, 16 * 1024).catch(() => "");
  const code = /<Code>([A-Za-z0-9.]{1,64})<\/Code>/.exec(body)?.[1];
  return new S3Error(`S3 answered HTTP ${status}${code ? ` (${code})` : ""}`, status, code);
}

/** @param {string} file */
async function hashFile(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Upload one file under the configured prefix. The signature covers the file's SHA-256, so the store
 * refuses a copy that arrives damaged.
 *
 * @param {S3Config} config
 * @param {string} name
 * @param {string} file
 * @param {{ now?: Date, timeoutMs?: number }} [options]
 * @returns {Promise<{ key: string, bytes: number }>}
 */
export async function uploadFile(config, name, file, options = {}) {
  const { size } = await stat(file);
  if (size > MAX_PUT_BYTES) throw new S3Error("The file is larger than 5 GiB, the most one S3 upload can take");
  const key = `${config.prefix}${name}`;
  const response = await send(config, {
    method: "PUT",
    url: objectUrl(config, key),
    payloadHash: await hashFile(file),
    headers: { "content-type": "application/gzip" },
    length: size,
    file,
    now: options.now ?? new Date(),
    timeoutMs: options.timeoutMs ?? TRANSFER_TIMEOUT_MS,
  });
  if ((response.statusCode ?? 0) >= 300) throw await refusal(response);
  response.resume();
  return { key, bytes: size };
}

/**
 * Download one object into a new file. An existing file is never overwritten.
 *
 * @param {S3Config} config
 * @param {string} name
 * @param {string} destination
 * @param {{ now?: Date, timeoutMs?: number }} [options]
 */
export async function downloadFile(config, name, destination, options = {}) {
  const handle = await open(destination, "wx", 0o600);
  try {
    const response = await send(config, {
      method: "GET",
      url: objectUrl(config, `${config.prefix}${name}`),
      payloadHash: EMPTY_SHA256,
      now: options.now ?? new Date(),
      timeoutMs: options.timeoutMs ?? TRANSFER_TIMEOUT_MS,
    });
    if ((response.statusCode ?? 0) >= 300) throw await refusal(response);
    await pipeline(response, handle.createWriteStream());
  } catch (err) {
    await handle.close().catch(() => {});
    await unlink(destination).catch(() => {});
    throw err;
  }
  await handle.close().catch(() => {});
}

/**
 * Delete one object under the configured prefix. A store answers success for a key that is not there.
 *
 * @param {S3Config} config
 * @param {string} name
 * @param {{ now?: Date, timeoutMs?: number }} [options]
 */
export async function deleteObject(config, name, options = {}) {
  const response = await send(config, {
    method: "DELETE",
    url: objectUrl(config, `${config.prefix}${name}`),
    payloadHash: EMPTY_SHA256,
    now: options.now ?? new Date(),
    timeoutMs: options.timeoutMs ?? IDLE_TIMEOUT_MS,
  });
  if ((response.statusCode ?? 0) >= 300) throw await refusal(response);
  response.resume();
}

/** @param {string} text */
const unescapeXml = (text) =>
  text.replace(/&(lt|gt|quot|apos|amp);/g, (_, name) => /** @type {Record<string, string>} */ ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[name]);

/**
 * The objects under the configured prefix, oldest key first.
 *
 * @param {S3Config} config
 * @param {{ now?: Date, timeoutMs?: number }} [options]
 * @returns {Promise<S3Object[]>}
 */
export async function listObjects(config, options = {}) {
  /** @type {S3Object[]} */
  const objects = [];
  /** @type {string | null} */
  let token = null;
  // 100 pages of 1,000 keys is far more than a backup folder holds.
  for (let page = 0; page < 100; page++) {
    /** @type {Record<string, string>} */
    const query = { "list-type": "2", prefix: config.prefix, ...(token ? { "continuation-token": token } : {}) };
    const response = await send(config, {
      method: "GET",
      url: objectUrl(config, "", query),
      payloadHash: EMPTY_SHA256,
      now: options.now ?? new Date(),
      timeoutMs: options.timeoutMs ?? TRANSFER_TIMEOUT_MS,
    });
    if ((response.statusCode ?? 0) >= 300) throw await refusal(response);
    const xml = await readText(response);
    for (const [, entry] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = /<Key>([\s\S]*?)<\/Key>/.exec(entry)?.[1];
      if (!key) continue;
      objects.push({
        key: unescapeXml(key),
        size: Number(/<Size>(\d+)<\/Size>/.exec(entry)?.[1] ?? 0),
        modified: /<LastModified>([^<]*)<\/LastModified>/.exec(entry)?.[1] ?? "",
      });
    }
    const next = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1];
    if (!/<IsTruncated>\s*true\s*<\/IsTruncated>/.test(xml) || !next) break;
    token = unescapeXml(next);
  }
  return objects.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}
