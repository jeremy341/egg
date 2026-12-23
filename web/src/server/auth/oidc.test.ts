import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetConfigForTests } from "@/server/config";
import {
  OidcError,
  checkTokenClaims,
  discover,
  emailDomainAllowed,
  oidcAccountId,
  parseAllowedDomains,
  profileFromClaims,
  resetOidcCaches,
  scopesWithOpenid,
} from "@/server/auth/oidc";

const ISSUER = "https://idp.example.com";

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected the call to throw");
}

function discoveryDoc(overrides: Record<string, unknown> = {}) {
  return {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/authorize`,
    token_endpoint: `${ISSUER}/token`,
    jwks_uri: `${ISSUER}/jwks`,
    ...overrides,
  };
}

function fetchReturning(body: unknown, status = 200) {
  return vi.fn(async (..._args: unknown[]) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  );
}

beforeEach(() => {
  vi.stubEnv("AUTH_OIDC_ISSUER", ISSUER);
  vi.stubEnv("AUTH_OIDC_CLIENT_ID", "egg-client");
  vi.stubEnv("AUTH_OIDC_CLIENT_SECRET", "egg-client-secret-value");
  resetConfigForTests();
  resetOidcCaches();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
  resetOidcCaches();
});

describe("account ids", () => {
  it("are oidc:<12 hex>:<sub>", () => {
    expect(oidcAccountId(ISSUER, "user-123")).toMatch(/^oidc:[0-9a-f]{12}:user-123$/);
  });

  it("carry a hash of the issuer, so two providers cannot share a sub", () => {
    const hash = createHash("sha256").update(ISSUER).digest("hex").slice(0, 12);
    expect(oidcAccountId(ISSUER, "42")).toBe(`oidc:${hash}:42`);
    expect(oidcAccountId("https://other.example.com", "42")).not.toBe(oidcAccountId(ISSUER, "42"));
  });

  it("are the same with or without a trailing slash on the issuer", () => {
    expect(oidcAccountId(`${ISSUER}/`, "42")).toBe(oidcAccountId(ISSUER, "42"));
    expect(oidcAccountId(`${ISSUER}//`, "42")).toBe(oidcAccountId(ISSUER, "42"));
  });
});

describe("allowed email domains", () => {
  it("parses spaces, case, a leading @ and empty entries", () => {
    expect(parseAllowedDomains(" Example.com, @Other.ORG ,, ")).toEqual(["example.com", "other.org"]);
    expect(parseAllowedDomains("")).toEqual([]);
    expect(parseAllowedDomains(undefined)).toEqual([]);
  });

  it("allows anyone when the list is empty", () => {
    expect(emailDomainAllowed("a@anywhere.test", false, [])).toBe(true);
    expect(emailDomainAllowed(null, false, [])).toBe(true);
  });

  it("allows an address only when it is verified and its domain is listed", () => {
    const allowed = ["example.com"];
    expect(emailDomainAllowed("sam@example.com", true, allowed)).toBe(true);
    expect(emailDomainAllowed("sam@EXAMPLE.com", true, allowed)).toBe(true);
    expect(emailDomainAllowed("sam@example.com", false, allowed)).toBe(false);
    expect(emailDomainAllowed("sam@sub.example.com", true, allowed)).toBe(false);
    expect(emailDomainAllowed(null, true, allowed)).toBe(false);
    expect(emailDomainAllowed("no-at-sign", true, allowed)).toBe(false);
  });
});

describe("profileFromClaims", () => {
  const issuer = ISSUER;

  it("refuses a token with no subject", () => {
    expect(thrown(() => profileFromClaims(issuer, {}))).toBeInstanceOf(OidcError);
    expect(thrown(() => profileFromClaims(issuer, { sub: "   " }))).toBeInstanceOf(OidcError);
  });

  it("uses the name, then preferred_username, then the email's local part, then a fallback", () => {
    expect(profileFromClaims(issuer, { sub: "1", name: "  Sam Lee  " }).name).toBe("Sam Lee");
    expect(profileFromClaims(issuer, { sub: "1", preferred_username: "sam.l" }).name).toBe("sam.l");
    expect(profileFromClaims(issuer, { sub: "1", email: "Sam.Lee@Example.com", email_verified: true }).name).toBe("sam.lee");
    expect(profileFromClaims(issuer, { sub: "1" }).name).toBe("Egg user");
  });

  it("keys the account by issuer and sub, and lower-cases the email", () => {
    const profile = profileFromClaims(issuer, { sub: "1", email: "Sam@Example.com", email_verified: true });
    expect(profile.id).toBe(oidcAccountId(issuer, "1"));
    expect(profile.email).toBe("sam@example.com");
    expect(profile.emailVerified).toBe(true);
    expect(profile.slackId).toBeNull();
  });

  it("refuses an unverified email when there is an allowlist", () => {
    const err = thrown(() =>
      profileFromClaims(issuer, { sub: "1", email: "sam@example.com", email_verified: false }, {
        allowedDomains: ["example.com"],
      })
    );
    expect(err).toBeInstanceOf(OidcError);
    expect((err as OidcError).code).toBe("email_unverified");
  });

  it("refuses an email whose domain is not allowed", () => {
    const err = thrown(() =>
      profileFromClaims(issuer, { sub: "1", email: "sam@other.test", email_verified: true }, {
        allowedDomains: ["example.com"],
      })
    );
    expect(err).toBeInstanceOf(OidcError);
    expect((err as OidcError).code).toBe("not_allowed");
  });

  it("refuses a missing email when there is an allowlist", () => {
    const err = thrown(() => profileFromClaims(issuer, { sub: "1" }, { allowedDomains: ["example.com"] }));
    expect((err as OidcError).code).toBe("not_allowed");
  });

  it("counts an address as verified when trustEmail is set, even without email_verified", () => {
    const profile = profileFromClaims(issuer, { sub: "1", email: "sam@example.com" }, {
      trustEmail: true,
      allowedDomains: ["example.com"],
    });
    expect(profile.emailVerified).toBe(true);
  });

  it("does not trust an unverified address without trustEmail", () => {
    const profile = profileFromClaims(issuer, { sub: "1", email: "sam@example.com" });
    expect(profile.emailVerified).toBe(false);
    expect(() => profileFromClaims(issuer, { sub: "1", email: "sam@example.com" }, {
      trustEmail: false,
      allowedDomains: ["example.com"],
    })).toThrow(OidcError);
  });
});

describe("checkTokenClaims", () => {
  const now = 1_800_000_000_000;
  const nowSeconds = now / 1000;

  it("rejects a missing or wrong nonce", () => {
    expect(thrown(() => checkTokenClaims({}, "expected"))).toBeInstanceOf(OidcError);
    expect(thrown(() => checkTokenClaims({ nonce: "other" }, "expected"))).toBeInstanceOf(OidcError);
    expect(() => checkTokenClaims({ nonce: "expected" }, "expected")).not.toThrow();
  });

  it("for a confirmation, rejects a missing auth_time", () => {
    expect(() => checkTokenClaims({ nonce: "n" }, "n", { confirm: true, now })).toThrow(OidcError);
  });

  it("for a confirmation, rejects an auth_time that is too old", () => {
    expect(() => checkTokenClaims({ nonce: "n", auth_time: nowSeconds - 3600 }, "n", { confirm: true, now })).toThrow(
      OidcError
    );
  });

  it("for a confirmation, accepts a recent auth_time", () => {
    expect(() => checkTokenClaims({ nonce: "n", auth_time: nowSeconds - 60 }, "n", { confirm: true, now })).not.toThrow();
  });

  it("does not need auth_time outside a confirmation", () => {
    expect(() => checkTokenClaims({ nonce: "n" }, "n", { now })).not.toThrow();
  });
});

describe("scopes", () => {
  it("always include openid, once", () => {
    expect(scopesWithOpenid("profile email")).toBe("openid profile email");
    expect(scopesWithOpenid("openid  email")).toBe("openid email");
  });
});

describe("discover", () => {
  it("accepts a discovery document whose issuer matches", async () => {
    const fetchImpl = fetchReturning(discoveryDoc());
    const doc = await discover(fetchImpl as unknown as typeof fetch, 1_000_000);
    expect(doc.token_endpoint).toBe(`${ISSUER}/token`);
    expect(fetchImpl.mock.calls[0][0]).toBe(`${ISSUER}/.well-known/openid-configuration`);
  });

  it("rejects a document that names a different issuer", async () => {
    const fetchImpl = fetchReturning(discoveryDoc({ issuer: "https://evil.example.com" }));
    await expect(discover(fetchImpl as unknown as typeof fetch, 1_000_000)).rejects.toThrow(/different issuer/);
  });

  it("rejects an http issuer that is not loopback, before fetching anything", async () => {
    vi.stubEnv("AUTH_OIDC_ISSUER", "http://idp.example.com");
    resetConfigForTests();
    const fetchImpl = fetchReturning(discoveryDoc({ issuer: "http://idp.example.com" }));
    await expect(discover(fetchImpl as unknown as typeof fetch, 1_000_000)).rejects.toBeInstanceOf(OidcError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("accepts http for a loopback issuer", async () => {
    vi.stubEnv("AUTH_OIDC_ISSUER", "http://localhost:8080");
    resetConfigForTests();
    const fetchImpl = fetchReturning(discoveryDoc({ issuer: "http://localhost:8080" }));
    await expect(discover(fetchImpl as unknown as typeof fetch, 1_000_000)).resolves.toMatchObject({
      issuer: "http://localhost:8080",
    });
  });

  it("accepts a trailing-slash difference between the configured and reported issuer", async () => {
    vi.stubEnv("AUTH_OIDC_ISSUER", `${ISSUER}/`);
    resetConfigForTests();
    const fetchImpl = fetchReturning(discoveryDoc());
    await expect(discover(fetchImpl as unknown as typeof fetch, 1_000_000)).resolves.toMatchObject({ issuer: ISSUER });
    // The discovery URL is built without a doubled slash.
    expect(fetchImpl.mock.calls[0][0]).toBe(`${ISSUER}/.well-known/openid-configuration`);
  });

  it("refuses when the provider answers with an error status", async () => {
    const fetchImpl = fetchReturning({}, 500);
    await expect(discover(fetchImpl as unknown as typeof fetch, 1_000_000)).rejects.toBeInstanceOf(OidcError);
  });
});
