import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config, resetConfigForTests } from "@/server/config";
import { sendMail, setMailSenderForTests, signWebhookBody, verifyWebhookSignature } from "@/server/mail";

const SECRET = "email-webhook-test-secret";

beforeEach(() => {
  vi.stubEnv("APP_SECRET", "a".repeat(32));
  vi.stubEnv("APP_URL", "http://localhost:3000");
  vi.stubEnv("EMAIL_WEBHOOK_URL", "https://mail.example.test/incoming");
  vi.stubEnv("EMAIL_WEBHOOK_SECRET", SECRET);
  resetConfigForTests();
  setMailSenderForTests(null);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  setMailSenderForTests(null);
  resetConfigForTests();
});

describe("mail webhook signatures", () => {
  it("round trips the exact timestamp and body", () => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = '{"to":"person@example.test","text":"hello"}';
    const signature = signWebhookBody(SECRET, timestamp, body);

    expect(signature).toMatch(/^sha256=[a-f0-9]{64}$/);
    expect(verifyWebhookSignature(SECRET, timestamp, body, signature)).toBe(true);
  });

  it("rejects a tampered body and a timestamp older than five minutes", () => {
    const now = 1_800_000_000;
    const timestamp = String(now);
    const body = "original body";
    const signature = signWebhookBody(SECRET, timestamp, body);

    expect(verifyWebhookSignature(SECRET, timestamp, "tampered body", signature, now)).toBe(false);
    const oldTimestamp = String(now - 301);
    expect(verifyWebhookSignature(SECRET, oldTimestamp, body, signWebhookBody(SECRET, oldTimestamp, body), now)).toBe(false);
  });

  it("signs configured mail POSTs with the raw JSON body", async () => {
    let request: RequestInit | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      request = init;
      return new Response(null, { status: 204 });
    }));
    const message = { to: "person@example.test", subject: "Invitation", text: "one-time link" };

    expect(await sendMail(message)).toBe(true);
    expect(request?.body).toBe(JSON.stringify(message));
    const headers = request?.headers as Record<string, string>;
    expect(verifyWebhookSignature(SECRET, headers["X-Egg-Timestamp"], String(request?.body), headers["X-Egg-Signature"])).toBe(true);
  });

  it("keeps mail POSTs unsigned when no secret is configured", async () => {
    vi.stubEnv("EMAIL_WEBHOOK_SECRET", " ");
    resetConfigForTests();
    let request: RequestInit | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      request = init;
      return new Response(null, { status: 204 });
    }));

    expect(config().EMAIL_WEBHOOK_SECRET).toBeUndefined();
    expect(await sendMail({ to: "person@example.test", subject: "Invite", text: "link" })).toBe(true);
    expect(request?.headers).toEqual({ "content-type": "application/json" });
  });
});
