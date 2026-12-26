import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { passesBotCheck } from "@/server/bot-protection";
import { config, resetConfigForTests } from "@/server/config";

const fetchMock = vi.fn();

function setTurnstile(secret: string | undefined, site?: string) {
  vi.stubEnv("TURNSTILE_SECRET_KEY", secret ?? "");
  vi.stubEnv("TURNSTILE_SITE_KEY", site ?? "");
  resetConfigForTests();
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetConfigForTests();
});

describe("Turnstile bot check", () => {
  it("passes without any network call when the keys are unset", async () => {
    setTurnstile(undefined);
    expect(await passesBotCheck(undefined, null)).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a missing token without calling Cloudflare when the keys are set", async () => {
    setTurnstile("secret-value", "site-value");
    expect(await passesBotCheck(undefined, "203.0.113.5")).toBe(false);
    expect(await passesBotCheck("", "203.0.113.5")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes when siteverify reports success, sending the secret, token and client address", async () => {
    setTurnstile("secret-value", "site-value");
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
    expect(await passesBotCheck("token-value", "203.0.113.5")).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    const sent = new URLSearchParams(String(init.body));
    expect(sent.get("secret")).toBe("secret-value");
    expect(sent.get("response")).toBe("token-value");
    expect(sent.get("remoteip")).toBe("203.0.113.5");
  });

  it("fails closed on a rejected token, a non-2xx reply, or a network error", async () => {
    setTurnstile("secret-value", "site-value");
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: false, "error-codes": ["invalid-input-response"] }), { status: 200 }));
    expect(await passesBotCheck("bad-token", null)).toBe(false);

    fetchMock.mockResolvedValueOnce(new Response("nope", { status: 500 }));
    expect(await passesBotCheck("token-value", null)).toBe(false);

    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await passesBotCheck("token-value", null)).toBe(false);
  });
});

describe("Turnstile configuration", () => {
  it("refuses a site key without a secret key, or the reverse", () => {
    setTurnstile(undefined, "site-value");
    expect(() => config()).toThrow(/TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY together/);
    setTurnstile("secret-value", undefined);
    expect(() => config()).toThrow(/TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY together/);
  });
});
