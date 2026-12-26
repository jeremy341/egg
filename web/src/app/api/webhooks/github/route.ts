import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { InFlightLimit, KeyedInFlight, readBytesLimited, webhookBodyReads } from "@/server/body-limit";
import { config, trustProxyEnabled } from "@/server/config";
import { clientIp } from "@/server/rate-limit";
import { admitRequest, rateLimiter } from "@/server/rate-limit-core";
import { claimDelivery, handleGithubEvent, matchesWebhookEventShape, recordMissedPush, releaseDelivery } from "@/server/github/webhook";
import { HttpError } from "@/server/http";
import { maintenanceState } from "@/server/maintenance";

/** 5 MiB bounds large supported events; the security page's `security-facts` mirrors this limit. */
const MAX_BODY_BYTES = 5 * 1024 * 1024;
/** A body that stops arriving for this long is dropped, which frees its in-flight slot. */
const BODY_IDLE_TIMEOUT_MS = 15_000;
/** Bounds slow body reads so they cannot occupy every in-flight slot. */
const BODY_DEADLINE_MS = 30_000;
const SIGNATURE_FORMAT = /^sha256=[0-9a-f]{64}$/;
/** Count only verified deliveries so bad signatures cannot exhaust the shared limit. */
const GLOBAL_WEBHOOK_LIMIT = 120;
const GLOBAL_WEBHOOK_WINDOW_MS = 60_000;
const GLOBAL_WEBHOOK_KEY = "webhook-global";

/** Bound unverified body reads and reserve capacity for previously verified sources. */
export const webhookPreReads = new InFlightLimit(webhookBodyReads.max - 1);
export const webhookPreReadsBySource = new KeyedInFlight(1);
const MAX_KNOWN_SOURCES = 512;
const knownSources = new Set<string>();

function rememberVerifiedSource(source: string | null): void {
  if (!source || knownSources.has(source)) return;
  if (knownSources.size >= MAX_KNOWN_SOURCES) {
    const oldest = knownSources.values().next();
    if (!oldest.done) knownSources.delete(oldest.value);
  }
  knownSources.add(source);
}

/** Test hook: forget in-flight admissions and learned addresses between cases. */
export function resetWebhookAdmissionForTests(): void {
  webhookPreReads.reset();
  webhookPreReadsBySource.reset();
  knownSources.clear();
}

const PAUSED = "Egg was read-only for maintenance when it arrived.";

function maintenanceResponse() {
  return NextResponse.json({ error: { code: "maintenance", message: "GitHub events are paused. Egg has not recorded this delivery as handled; redeliver it after maintenance." } }, { status: 503, headers: { "Retry-After": "60" } });
}

function sameSignature(expected: string, given: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Hash raw body bytes as they arrive, then compare the HMAC in constant time. */
async function readSignedBody(req: NextRequest, secret: string, signature: string): Promise<Buffer | null> {
  const mac = createHmac("sha256", secret);
  const bytes = await readBytesLimited(req, MAX_BODY_BYTES, {
    idleTimeoutMs: BODY_IDLE_TIMEOUT_MS,
    deadlineMs: BODY_DEADLINE_MS,
    onChunk: (chunk) => mac.update(chunk),
  });
  return sameSignature(`sha256=${mac.digest("hex")}`, signature) ? bytes : null;
}

/** Public endpoint: reject malformed headers before buffering and verify an HMAC over the raw body. */
export async function POST(req: NextRequest) {
  const secret = config().GITHUB_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "webhook not configured" }, { status: 503 });
  }
  // GitHub always sends Content-Length. Without it the size cannot be bounded
  // before reading, so it is refused.
  const declared = req.headers.get("content-length");
  if (declared === null) return NextResponse.json({ error: "length required" }, { status: 411 });
  if (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "payload too large" }, { status: 413 });
  }
  const signature = req.headers.get("x-hub-signature-256");
  if (!signature || !SIGNATURE_FORMAT.test(signature)) {
    return NextResponse.json({ error: "bad signature" }, { status: 401 });
  }

  // Per address, after the cheap refusals above. Never banned: GitHub's deliveries come from a few addresses.
  const limited = admitRequest(req.headers, { trustProxy: trustProxyEnabled(), bucket: "webhook" });
  if (limited.refused) {
    return NextResponse.json(
      { error: "too many webhook deliveries from this address; redeliver shortly" },
      { status: 429, headers: { "Retry-After": String(limited.retryAfterSeconds) } }
    );
  }

  // Bound unverified readers before HMAC verification; known sources retain reserved capacity.
  const source = clientIp(req.headers);
  const known = source !== null && knownSources.has(source);
  const releasePre = known ? null : webhookPreReads.acquire();
  const releaseSource = known || source === null ? null : webhookPreReadsBySource.acquire(source);
  // A missing per-source handle is expected without an address or for a known source.
  const refused = (!known && releasePre === null) || (!known && source !== null && releaseSource === null);
  if (refused) {
    releasePre?.();
    releaseSource?.();
    return NextResponse.json(
      { error: "too many unverified webhook bodies are being received; redeliver shortly" },
      { status: 503, headers: { "Retry-After": "5" } }
    );
  }

  const releaseBody = webhookBodyReads.acquire();
  if (!releaseBody) {
    releasePre?.();
    releaseSource?.();
    return NextResponse.json(
      { error: "too many webhook deliveries are being received; redeliver shortly" },
      { status: 503, headers: { "Retry-After": "5" } }
    );
  }
  let body: Buffer | null = null;
  try {
    body = await readSignedBody(req, secret, signature);
  } catch (err) {
    if (err instanceof HttpError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  } finally {
    releaseBody();
    releasePre?.();
    releaseSource?.();
  }
  if (!body) return NextResponse.json({ error: "bad signature" }, { status: 401 });
  // Known sources bypass the pre-read caps so an unverified flood cannot block redeliveries.
  rememberVerifiedSource(source);
  // Count only verified deliveries against the global ceiling.
  const global = rateLimiter().check(GLOBAL_WEBHOOK_KEY, GLOBAL_WEBHOOK_LIMIT, GLOBAL_WEBHOOK_WINDOW_MS);
  if (!global.allowed) {
    return NextResponse.json(
      { error: "too many webhook deliveries; redeliver shortly" },
      { status: 429, headers: { "Retry-After": String(global.retryAfterSeconds) } }
    );
  }
  const raw = body.toString("utf8");

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }
  const event = req.headers.get("x-github-event") ?? "";
  if (!matchesWebhookEventShape(event, payload)) {
    return NextResponse.json({ handled: false, deployments: [], note: "unsupported event or payload" });
  }
  // Do not claim replay state while maintenance prevents event handling.
  if ((await maintenanceState()).active) {
    if (event === "push") await recordMissedPush(payload, PAUSED);
    return maintenanceResponse();
  }
  // The event header is unsigned, so include it in the replay key with the signed body.
  const eventHash = createHash("sha256").update(event).update("\0").update(raw).digest("hex");
  if (!(await claimDelivery(eventHash))) {
    return NextResponse.json({ handled: false, deployments: [], note: "duplicate delivery" });
  }
  try {
    const result = await handleGithubEvent(event, payload);
    return NextResponse.json(result);
  } catch (err) {
    await releaseDelivery(eventHash);
    const paused = err instanceof HttpError && err.code === "maintenance";
    if (event === "push") await recordMissedPush(payload, paused ? PAUSED : "Egg hit an error while handling it.");
    if (paused) return maintenanceResponse();
    console.error("webhook failed", err);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
