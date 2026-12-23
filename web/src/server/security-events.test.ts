import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetConfigForTests } from "@/server/config";
import { verifyWebhookSignature } from "@/server/mail";
import { emitSecurityEvent, SECURITY_EVENT_TYPES } from "@/server/security-events";

const SERVER_DIR = __dirname;
const API_DIR = resolve(SERVER_DIR, "../app/api");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

function enableWebhook() {
  vi.stubEnv("APP_SECRET", "a".repeat(32));
  vi.stubEnv("APP_URL", "http://localhost:3000");
  vi.stubEnv("SECURITY_EVENT_WEBHOOK_URL", "https://events.example.test/egg");
  resetConfigForTests();
}

beforeEach(enableWebhook);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetConfigForTests();
});

describe("security event delivery", () => {
  it("starts delivery without waiting for the receiver", () => {
    let request: RequestInit | undefined;
    const fetchMock = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      request = init;
      return new Promise<Response>(() => {});
    });
    vi.stubGlobal("fetch", fetchMock);

    expect(emitSecurityEvent({ type: "signin.succeeded", userId: "user-1" })).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(request?.method).toBe("POST");
    expect(request?.headers).toEqual({ "content-type": "application/json" });
  });

  it.each([
    ["a 500 response", () => Promise.resolve(new Response(null, { status: 500 }))],
    ["a timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
    ["a synchronous fetch error", () => { throw new Error("offline"); }],
  ])("never throws for %s", async (_label, implementation) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(implementation));
    try {
      expect(() => emitSecurityEvent({ type: "signin.failed" })).not.toThrow();
      await vi.waitFor(() =>
        expect(warning).toHaveBeenCalledWith(
          "Security event delivery failed",
          _label === "a 500 response" ? "HTTP 500" : "request error",
        )
      );
    } finally {
      warning.mockRestore();
    }
  });

  it("omits identifiers and sensitive detail when a failed attempt has no account", () => {
    let body = "";
    vi.stubGlobal("fetch", vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      body = String(init?.body);
      return Promise.resolve(new Response(null, { status: 204 }));
    }));
    const submittedPassword = "submitted-password-value";
    const submittedCode = "481516";

    emitSecurityEvent({
      type: "signin.failed",
      detail: {
        password: submittedPassword,
        token: "opaque-token-value",
        emailCode: submittedCode,
        safe: "not an allowlisted operational detail",
      },
    });

    const payload = JSON.parse(body);
    expect(payload).toMatchObject({ type: "signin.failed", detail: null });
    expect(payload).not.toHaveProperty("userId");
    expect(body).not.toContain(submittedPassword);
    expect(body).not.toContain(submittedCode);
    expect(body).not.toContain("opaque-token-value");
  });

  it("omits a user id that contains an email address", () => {
    let body = "";
    vi.stubGlobal("fetch", vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      body = String(init?.body);
      return Promise.resolve(new Response(null, { status: 204 }));
    }));

    emitSecurityEvent({ type: "signin.succeeded", userId: "dev:person@example.test" });

    expect(JSON.parse(body)).not.toHaveProperty("userId");
    expect(body).not.toContain("person@example.test");
  });

  it("caps detail and signs event requests with the shared secret", () => {
    const secret = "shared-event-secret";
    vi.stubEnv("SECURITY_EVENT_WEBHOOK_SECRET", secret);
    resetConfigForTests();
    let request: RequestInit | undefined;
    vi.stubGlobal("fetch", vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      request = init;
      return Promise.resolve(new Response(null, { status: 204 }));
    }));

    emitSecurityEvent({ type: "signup_invite.created", detail: { method: "password".repeat(500), count: 7 } });

    const headers = request?.headers as Record<string, string>;
    const body = String(request?.body);
    const payload = JSON.parse(body);
    expect(Buffer.byteLength(JSON.stringify(payload.detail), "utf8")).toBeLessThanOrEqual(1024);
    expect(payload.detail).toEqual({ count: 7 });
    expect(verifyWebhookSignature(secret, headers["X-Egg-Timestamp"], body, headers["X-Egg-Signature"])).toBe(true);
  });

  it("drops events when no URL is configured", () => {
    vi.stubEnv("SECURITY_EVENT_WEBHOOK_URL", "");
    resetConfigForTests();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    expect(emitSecurityEvent({ type: "signin.failed" })).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("has a source emission for every exported event type", () => {
    const source = [...sourceFiles(SERVER_DIR), ...sourceFiles(API_DIR)]
      .filter((file) => !file.endsWith("security-events.ts"))
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    const missing = SECURITY_EVENT_TYPES.filter((type) => !source.includes(`type: "${type}"`));

    expect(SECURITY_EVENT_TYPES).toContain("signin.failed");
    expect(missing).toEqual([]);
  });
});
