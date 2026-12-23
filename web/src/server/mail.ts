import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "@/server/config";

/**
 * Email is optional. With EMAIL_WEBHOOK_URL set, each message is POSTed as JSON
 * to that URL; without it, `mailConfigured()` is false and callers fall back to
 * showing a link once. Nothing here logs the message body, because invitation
 * links are bearer secrets.
 */
export type MailMessage = { to: string; subject: string; text: string };
export type MailSender = (message: MailMessage) => Promise<void>;

/** HMAC-SHA256 of the exact `${timestamp}.${body}` bytes used by webhook receivers. */
export function signWebhookBody(secret: string, timestamp: string | number, body: string): string {
  const digest = createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex");
  return `sha256=${digest}`;
}

/** Verify a webhook signature and reject timestamps outside the five-minute clock window. */
export function verifyWebhookSignature(
  secret: string,
  timestamp: string | number,
  body: string,
  signature: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  const timestampText = String(timestamp);
  if (!/^\d{1,15}$/.test(timestampText)) return false;
  const timestampSeconds = Number(timestampText);
  if (!Number.isSafeInteger(timestampSeconds) || Math.abs(nowSeconds - timestampSeconds) > 5 * 60) return false;
  if (!/^sha256=[a-f0-9]{64}$/i.test(signature)) return false;

  const expected = Buffer.from(signWebhookBody(secret, timestampText, body).slice("sha256=".length), "hex");
  const received = Buffer.from(signature.slice("sha256=".length), "hex");
  return timingSafeEqual(expected, received);
}

let override: MailSender | null = null;

/** Test hook: replace the transport. Pass null to restore the configured one. */
export function setMailSenderForTests(sender: MailSender | null): void {
  override = sender;
}

export function mailConfigured(): boolean {
  return override !== null || Boolean(config().EMAIL_WEBHOOK_URL);
}

/** Send one message. Resolves true when delivered, false when no transport is set or it failed. */
export async function sendMail(message: MailMessage): Promise<boolean> {
  try {
    if (override) {
      await override(message);
      return true;
    }
    const url = config().EMAIL_WEBHOOK_URL;
    if (!url) return false;
    const body = JSON.stringify(message);
    const headers: Record<string, string> = { "content-type": "application/json" };
    const secret = config().EMAIL_WEBHOOK_SECRET;
    if (secret) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      headers["X-Egg-Timestamp"] = timestamp;
      headers["X-Egg-Signature"] = signWebhookBody(secret, timestamp, body);
    }
    const res = await fetch(url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch (err) {
    console.warn("email send failed", err instanceof Error ? err.name : "error");
    return false;
  }
}
