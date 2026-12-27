import { describe, expect, it, vi } from "vitest";
import { metadata } from "@/app/(auth)/login/link/page";

vi.mock("@/lib/fonts", () => ({ pixel: { variable: "" } }));

describe("the login-link confirmation page", () => {
  it("keeps the Origin header on its form post and the token out of referrers", () => {
    // Under "no-referrer" a browser posts `Origin: null`, which the same-origin check refuses.
    expect(metadata.referrer).toBe("strict-origin");
  });
});
