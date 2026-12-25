import { afterEach, describe, expect, it, vi } from "vitest";
import { api, apiErrorCode } from "@/components/api";

describe("API error codes", () => {
  it("reads string codes from API errors only", () => {
    expect(apiErrorCode(Object.assign(new Error("Sign in again."), { code: "reauth_required" }))).toBe("reauth_required");
    expect(apiErrorCode(Object.assign(new Error("Unknown error."), { code: 409 }))).toBeUndefined();
    expect(apiErrorCode({ code: "confirm_orphans" })).toBeUndefined();
  });
});

describe("API answers", () => {
  afterEach(() => vi.unstubAllGlobals());
  const answer = (body: string | null, status: number) => vi.stubGlobal("fetch", async () => new Response(body, { status }));

  it("fails a success answer it cannot read", async () => {
    for (const body of ["<!doctype html><title>Proxy</title>", '{"env":[', ""]) {
      answer(body, 200);
      await expect(api("/api/thing", { method: "POST" })).rejects.toThrow("could not be read");
    }
  });

  it("accepts readable answers and an empty 204", async () => {
    answer('{"ok":true}', 200);
    await expect(api("/api/thing")).resolves.toEqual({ ok: true });
    answer(null, 204);
    await expect(api("/api/thing", { method: "DELETE" })).resolves.toEqual({});
  });

  it("still reports the status of an unreadable error answer", async () => {
    answer("<html>Bad gateway</html>", 502);
    await expect(api("/api/thing")).rejects.toThrow("Request failed (502)");
  });
});
