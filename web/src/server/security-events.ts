import { randomUUID } from "node:crypto";
import { config } from "@/server/config";
import { signWebhookBody } from "@/server/mail";

export const SECURITY_EVENT_TYPES = [
  "signin.succeeded",
  "signin.failed",
  "account.registered",
  "account.password_changed",
  "account.passkey_added",
  "account.passkey_removed",
  "admin.granted",
  "admin.revoked",
  "instance.claimed",
  "sessions.revoked_all",
  "signup_invite.created",
] as const;

export type SecurityEventType = (typeof SECURITY_EVENT_TYPES)[number];

const MAX_DETAIL_BYTES = 1024;
const ALLOWED_METHODS = new Set(["hackclub", "oidc", "password", "email_code", "local", "dev"]);
const ALLOWED_REASONS = new Set(["invalid_credentials", "invalid_code", "verification_failed"]);

/** Keep only small operational labels and counts; credentials, identifiers and free text are dropped. */
function safeDetail(input: Record<string, unknown> | undefined): Record<string, string | number | boolean> | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const detail: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === "method" && typeof value === "string" && ALLOWED_METHODS.has(value)) detail.method = value;
    else if (key === "reason" && typeof value === "string" && ALLOWED_REASONS.has(value)) detail.reason = value;
    else if ((key === "count" || key === "days") && typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000) detail[key] = value;
    else if (key === "enabled" && typeof value === "boolean") detail.enabled = value;
  }
  if (Object.keys(detail).length === 0 || Buffer.byteLength(JSON.stringify(detail), "utf8") > MAX_DETAIL_BYTES) return null;
  return detail;
}

function safeUserId(userId: string | undefined): string | undefined {
  if (!userId || userId.length > 128 || /[@\s]/.test(userId)) return undefined;
  return userId;
}

export type SecurityEventInput = {
  type: SecurityEventType;
  /** Omit this for failures where the account is unknown or has not been verified. */
  userId?: string;
  /** Only a small allowlist of operational metadata is sent. */
  detail?: Record<string, unknown>;
};

/** Best-effort delivery; failures are logged and never reach the caller. */
export function emitSecurityEvent(event: SecurityEventInput): void {
  try {
    const settings = config();
    const url = settings.SECURITY_EVENT_WEBHOOK_URL;
    if (!url) return;

    const userId = safeUserId(event.userId);
    const payload = JSON.stringify({
      id: randomUUID(),
      type: event.type,
      at: new Date().toISOString(),
      ...(userId ? { userId } : {}),
      detail: safeDetail(event.detail),
    });
    const headers: Record<string, string> = { "content-type": "application/json" };
    const secret = settings.SECURITY_EVENT_WEBHOOK_SECRET;
    if (secret) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      headers["X-Egg-Timestamp"] = timestamp;
      headers["X-Egg-Signature"] = signWebhookBody(secret, timestamp, payload);
    }

    void fetch(url, {
      method: "POST",
      headers,
      body: payload,
      signal: AbortSignal.timeout(5000),
    })
      .then((response) => {
        if (!response.ok) console.warn("Security event delivery failed", `HTTP ${response.status}`);
      })
      .catch(() => console.warn("Security event delivery failed", "request error"));
  } catch {
    console.warn("Security event delivery failed", "request error");
  }
}
