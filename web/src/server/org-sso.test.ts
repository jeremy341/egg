import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { oidcAccountId } from "@/server/auth/oidc";
import { createSession, userForSessionToken } from "@/server/auth/session";
import { resetConfigForTests } from "@/server/config";
import { schema } from "@/server/db";
import { createOrganization } from "@/server/organizations";
import { HttpError } from "@/server/http";
import {
  checkDomain,
  claimDomain,
  normalizeClaimedDomain,
  setRequireSso,
  type TxtResolver,
} from "@/server/org-sso";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
beforeAll(async () => {
  vi.stubEnv("AUTH_OIDC_ISSUER", "https://idp.example.com");
  vi.stubEnv("AUTH_OIDC_CLIENT_ID", "egg-client");
  vi.stubEnv("AUTH_OIDC_CLIENT_SECRET", "egg-client-secret-value");
  ctx = await useFreshDb();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  resetConfigForTests();
  await ctx.cleanup();
});

/** Resolver that answers with one TXT record per value, for any name. */
function txtRecords(...values: string[]): TxtResolver {
  return { resolveTxt: async () => values.map((value) => [value]) };
}

async function person(id: string, email: string | null = null, identity = oidcAccountId("https://idp.example.com", id)) {
  await ctx.db.insert(schema.users).values({ id, hackClubId: identity, name: id, email, emailVerified: true, createdAt: new Date() });
  return id;
}

/** An organization whose owner has verified `domain`. */
async function verifiedOrg(owner: string, domain: string) {
  const { id: orgId } = await createOrganization(owner, `${owner} org`);
  const claim = await claimDomain(owner, orgId, domain);
  const result = await checkDomain(owner, orgId, claim.id, txtRecords(claim.txtValue));
  expect(result.verified).toBe(true);
  return orgId;
}

it("refuses public mail providers and names that are not domains", () => {
  expect(() => normalizeClaimedDomain("Gmail.com")).toThrow(HttpError);
  expect(() => normalizeClaimedDomain("mail.yahoo.com")).toThrow(HttpError);
  expect(() => normalizeClaimedDomain("localhost")).toThrow(HttpError);
  expect(() => normalizeClaimedDomain("10.0.0.1")).toThrow(HttpError);
  expect(normalizeClaimedDomain(" @Example.COM. ")).toBe("example.com");
});

it("lets one organization verify a domain, and refuses the same domain for a second", async () => {
  const first = await person("claim-first-owner");
  const second = await person("claim-second-owner");
  const { id: firstOrg } = await createOrganization(first, "First");
  const { id: secondOrg } = await createOrganization(second, "Second");
  const a = await claimDomain(first, firstOrg, "contested.example");
  const b = await claimDomain(second, secondOrg, "contested.example");

  // The DNS answer carries both organizations' values, so only the one-organization rule can refuse the second.
  const both = txtRecords(a.txtValue, b.txtValue);
  expect((await checkDomain(first, firstOrg, a.id, both)).verified).toBe(true);
  await expect(checkDomain(second, secondOrg, b.id, both)).rejects.toMatchObject({ status: 409 });
});

it("turns require-SSO on only for an owner signed in through OIDC, with a verified domain", async () => {
  const owner = await person("sso-owner", "owner@example.org");
  const { id: orgId } = await createOrganization(owner, "Needs SSO");

  await expect(setRequireSso(owner, orgId, true, { viaOidc: false })).rejects.toMatchObject({ code: "sso_reauth_required" });
  await expect(setRequireSso(owner, orgId, true, { viaOidc: true })).rejects.toMatchObject({ status: 409 });

  const claim = await claimDomain(owner, orgId, "needs-sso.example");
  await checkDomain(owner, orgId, claim.id, txtRecords(claim.txtValue));

  vi.stubEnv("AUTH_OIDC_ALLOWED_DOMAINS", "elsewhere.example");
  resetConfigForTests();
  await expect(setRequireSso(owner, orgId, true, { viaOidc: true })).rejects.toMatchObject({ status: 409 });
  vi.stubEnv("AUTH_OIDC_ALLOWED_DOMAINS", "needs-sso.example");
  resetConfigForTests();
  await setRequireSso(owner, orgId, true, { viaOidc: true });
  const org = await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId)).get();
  expect(org?.requireSso).toBe(true);
  // An empty list admits every provider account again, for the tests below.
  vi.stubEnv("AUTH_OIDC_ALLOWED_DOMAINS", "");
  resetConfigForTests();
});

it("holds members on a verified domain to OIDC sign-in, but not the instance administrator", async () => {
  const owner = await person("gate-owner", "owner@gate.example");
  const member = await person("gate-member", "member@gate.example");
  const admin = await person("gate-admin", "admin@gate.example");
  const orgId = await verifiedOrg(owner, "gate.example");
  await ctx.db.insert(schema.orgMembers).values([
    { orgId, userId: member, role: "member", createdAt: new Date() },
    { orgId, userId: admin, role: "member", createdAt: new Date() },
  ]);
  await setRequireSso(owner, orgId, true, { viaOidc: true });
  vi.stubEnv("SECURITY_REPORT_ADMIN_ID", admin);
  try {
    await expect(createSession(member, null)).rejects.toMatchObject({ code: "sso_required" });
    await expect(createSession(member, null, undefined, { viaOidc: true })).resolves.toBeDefined();
    await expect(createSession(admin, null)).resolves.toBeDefined();
  } finally {
    delete process.env.SECURITY_REPORT_ADMIN_ID;
    resetConfigForTests();
  }
});

it("ends a password session that predates require-SSO, but keeps an OIDC session", async () => {
  const owner = await person("revoke-owner", "owner@revoke.example");
  const member = await person("revoke-member", "member@revoke.example");
  const orgId = await verifiedOrg(owner, "revoke.example");
  await ctx.db.insert(schema.orgMembers).values({ orgId, userId: member, role: "member", createdAt: new Date() });
  const passwordSession = await createSession(member, null);
  const oidcSession = await createSession(member, null, undefined, { viaOidc: true });
  expect(await userForSessionToken(passwordSession.token)).not.toBeNull();

  await setRequireSso(owner, orgId, true, { viaOidc: true });

  expect(await userForSessionToken(passwordSession.token)).toBeNull();
  expect(await userForSessionToken(oidcSession.token)).not.toBeNull();
});

it("refuses to require SSO while a member's account could not sign in that way", async () => {
  const owner = await person("strand-owner", "owner@strand.example");
  const member = await person("strand-member", "member@strand.example", "local-password-account");
  const orgId = await verifiedOrg(owner, "strand.example");
  await ctx.db.insert(schema.orgMembers).values({ orgId, userId: member, role: "member", createdAt: new Date() });

  await expect(setRequireSso(owner, orgId, true, { viaOidc: true })).rejects.toMatchObject({ status: 409 });
});
