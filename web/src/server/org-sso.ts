import { randomBytes } from "node:crypto";
import { promises as dns } from "node:dns";
import { and, eq, isNotNull, ne } from "drizzle-orm";
import { oidcAccountId, parseAllowedDomains } from "@/server/auth/oidc";
import { audit } from "@/server/audit";
import { isInstanceAdmin } from "@/server/admin-identity";
import { config, oidcConfigured } from "@/server/config";
import { getDb, schema } from "@/server/db";
import { HttpError, notFound } from "@/server/http";
import { assertOrgRole } from "@/server/organizations";

/**
 * Organization email domains and "require SSO". A domain is proven by a TXT record at `_egg-verify.<domain>`
 * carrying this organization's token, and one organization can verify a domain at a time. When an organization
 * requires SSO, its members whose email is on a verified domain may sign in only with the instance's OpenID
 * Connect provider. Instance administrators are never held to it, and the rule stops applying when OpenID
 * Connect is not configured or when the host sets `EGG_DISABLE_REQUIRE_SSO=1`.
 */

export const DOMAIN_TXT_HOST_PREFIX = "_egg-verify";
const TXT_VALUE_PREFIX = "egg-domain-verification=";
/** Set to 1 in the host's environment to stop enforcing require-SSO without touching the database. */
export const SSO_BREAK_GLASS_ENV = "EGG_DISABLE_REQUIRE_SSO";

/** Consumer mail providers. Their domains belong to everyone, so no organization may claim one. Best effort. */
const PUBLIC_MAIL_DOMAINS = [
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "hotmail.co.uk",
  "yahoo.com", "yahoo.co.uk", "ymail.com", "aol.com", "icloud.com", "me.com", "mac.com",
  "protonmail.com", "proton.me", "pm.me", "zoho.com", "gmx.com", "gmx.net", "gmx.de", "mail.com",
  "yandex.com", "yandex.ru", "qq.com", "163.com", "126.com", "sina.com", "hey.com", "fastmail.com",
  "tutanota.com", "tuta.io", "web.de", "t-online.de", "orange.fr", "free.fr", "laposte.net",
];
const DOMAIN_PATTERN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const NO_RECORD = new Set(["ENODATA", "ENOTFOUND", "ENODOMAIN"]);

export type TxtResolver = { resolveTxt: (name: string) => Promise<string[][]> };

export type OrgDomainView = {
  id: string;
  domain: string;
  verified: boolean;
  /** The name and value to publish. Only administrators see these. */
  txtHost: string;
  txtValue: string;
  createdAt: Date;
  verifiedAt: Date | null;
  lastCheckedAt: Date | null;
};

export function isPublicMailDomain(domain: string): boolean {
  return PUBLIC_MAIL_DOMAINS.some((mail) => domain === mail || domain.endsWith(`.${mail}`));
}

/** A lower-case domain without a trailing dot, or a 400 for anything that cannot be proven or should not be claimed. */
export function normalizeClaimedDomain(raw: string): string {
  const domain = raw.trim().toLowerCase().replace(/^@/, "").replace(/\.$/, "");
  if (!DOMAIN_PATTERN.test(domain)) throw new HttpError(400, "Enter a domain name such as example.com.", "invalid");
  if (isPublicMailDomain(domain)) {
    throw new HttpError(400, "A public mail provider cannot be verified. Enter a domain your organization controls.", "invalid");
  }
  return domain;
}

function view(row: typeof schema.orgDomains.$inferSelect): OrgDomainView {
  return {
    id: row.id,
    domain: row.domain,
    verified: row.verifiedAt !== null,
    txtHost: `${DOMAIN_TXT_HOST_PREFIX}.${row.domain}`,
    txtValue: `${TXT_VALUE_PREFIX}${row.token}`,
    createdAt: row.createdAt,
    verifiedAt: row.verifiedAt,
    lastCheckedAt: row.lastCheckedAt,
  };
}

/**
 * Refuse a change that would shut members out of their own accounts. A provider sign-in is never linked to an
 * existing account by email, so a held member whose account did not come from the provider has no way back in.
 */
async function assertNobodyStranded(orgId: string, domains: string[]): Promise<void> {
  const issuer = config().AUTH_OIDC_ISSUER;
  if (!issuer || domains.length === 0) return;
  const prefix = oidcAccountId(issuer, "");
  const db = await getDb();
  const members = await db.select({ id: schema.users.id, email: schema.users.email, identity: schema.users.hackClubId })
    .from(schema.orgMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.orgMembers.userId))
    .where(eq(schema.orgMembers.orgId, orgId));
  let stranded = 0;
  for (const member of members) {
    const domain = member.email?.split("@").pop()?.toLowerCase();
    if (!domain || !domains.includes(domain) || member.identity?.startsWith(prefix)) continue;
    if (!(await isInstanceAdmin(member.id))) stranded++;
  }
  if (stranded > 0) {
    throw new HttpError(
      409,
      `${stranded} member(s) on ${domains.join(", ")} have accounts that do not use OpenID Connect and would be locked out of them.`,
      "conflict",
    );
  }
}

/** Start a claim, or return the existing one. Anyone who can administer the organization may start one. */
export async function claimDomain(actorId: string, orgId: string, rawDomain: string, now = new Date()): Promise<OrgDomainView> {
  await assertOrgRole(actorId, orgId, "admin");
  const domain = normalizeClaimedDomain(rawDomain);
  const db = await getDb();
  const existing = await db.select().from(schema.orgDomains)
    .where(and(eq(schema.orgDomains.orgId, orgId), eq(schema.orgDomains.domain, domain))).get();
  if (existing) return view(existing);
  const row = {
    id: randomBytes(12).toString("hex"),
    orgId,
    domain,
    token: randomBytes(16).toString("hex"),
    createdAt: now,
    verifiedAt: null,
    lastCheckedAt: null,
  };
  await db.insert(schema.orgDomains).values(row);
  await audit(actorId, "org.domain.claim", row.id, { domain }, { level: "organization", orgId });
  return view(row);
}

export async function listDomains(actorId: string, orgId: string): Promise<OrgDomainView[]> {
  await assertOrgRole(actorId, orgId, "admin");
  const db = await getDb();
  const rows = await db.select().from(schema.orgDomains)
    .where(eq(schema.orgDomains.orgId, orgId))
    .orderBy(schema.orgDomains.domain);
  return rows.map(view);
}

/** TXT lookups: "no record" is an answer; any other failure is not, so it is reported instead of guessed. */
async function lookupTxt(name: string, resolver: TxtResolver): Promise<string[][]> {
  try {
    return await resolver.resolveTxt(name);
  } catch (err) {
    if (NO_RECORD.has((err as NodeJS.ErrnoException).code ?? "")) return [];
    throw new HttpError(503, "DNS could not be checked right now. Try again in a minute.", "unavailable");
  }
}

/** Look for the TXT record now. Verifies the domain when it is there and no other organization holds it. */
export async function checkDomain(
  actorId: string,
  orgId: string,
  domainId: string,
  resolver: TxtResolver = dns,
  now = new Date(),
): Promise<{ verified: boolean; reason: string | null; domain: OrgDomainView }> {
  await assertOrgRole(actorId, orgId, "admin");
  const db = await getDb();
  const row = await db.select().from(schema.orgDomains)
    .where(and(eq(schema.orgDomains.id, domainId), eq(schema.orgDomains.orgId, orgId))).get();
  if (!row) throw notFound("Domain not found");
  if (row.verifiedAt) return { verified: true, reason: null, domain: view(row) };

  const expected = `${TXT_VALUE_PREFIX}${row.token}`;
  const records = await lookupTxt(`${DOMAIN_TXT_HOST_PREFIX}.${row.domain}`, resolver);
  if (!records.some((record) => record.join("") === expected)) {
    await db.update(schema.orgDomains).set({ lastCheckedAt: now }).where(eq(schema.orgDomains.id, row.id));
    return {
      verified: false,
      reason: `No TXT record ${DOMAIN_TXT_HOST_PREFIX}.${row.domain} with the value ${expected} yet. DNS changes can take a few minutes.`,
      domain: view({ ...row, lastCheckedAt: now }),
    };
  }

  const org = await db.select({ requireSso: schema.organizations.requireSso }).from(schema.organizations)
    .where(eq(schema.organizations.id, orgId)).get();
  if (org?.requireSso) await assertNobodyStranded(orgId, [row.domain]);

  try {
    await db.transaction(async (tx) => {
      const other = await tx.select({ id: schema.orgDomains.id }).from(schema.orgDomains)
        .where(and(
          eq(schema.orgDomains.domain, row.domain),
          isNotNull(schema.orgDomains.verifiedAt),
          ne(schema.orgDomains.orgId, orgId),
        )).get();
      if (other) throw new HttpError(409, "Another organization has already verified this domain.", "conflict");
      await tx.update(schema.orgDomains).set({ verifiedAt: now, lastCheckedAt: now }).where(eq(schema.orgDomains.id, row.id));
    });
  } catch (err) {
    // The partial unique index also settles a race between two organizations verifying at once.
    if (err instanceof Error && err.message.includes("UNIQUE constraint failed")) {
      throw new HttpError(409, "Another organization has already verified this domain.", "conflict");
    }
    throw err;
  }
  await audit(actorId, "org.domain.verify", row.id, { domain: row.domain }, { level: "organization", orgId });
  return { verified: true, reason: null, domain: view({ ...row, verifiedAt: now, lastCheckedAt: now }) };
}

/** Removing a domain also stops its members from being held to SSO. */
export async function removeDomain(actorId: string, orgId: string, domainId: string): Promise<void> {
  await assertOrgRole(actorId, orgId, "admin");
  const db = await getDb();
  const removed = await db.delete(schema.orgDomains)
    .where(and(eq(schema.orgDomains.id, domainId), eq(schema.orgDomains.orgId, orgId)))
    .returning({ domain: schema.orgDomains.domain });
  if (removed.length === 0) throw notFound("Domain not found");
  await audit(actorId, "org.domain.remove", domainId, { domain: removed[0].domain }, { level: "organization", orgId });
}

export type SsoSettings = { requireSso: boolean; oidcAvailable: boolean; verifiedDomains: string[] };

export async function ssoSettings(actorId: string, orgId: string): Promise<SsoSettings> {
  await assertOrgRole(actorId, orgId, "guest");
  const db = await getDb();
  const org = await db.select({ requireSso: schema.organizations.requireSso }).from(schema.organizations)
    .where(eq(schema.organizations.id, orgId)).get();
  if (!org) throw notFound("Organization not found");
  const verified = await db.select({ domain: schema.orgDomains.domain }).from(schema.orgDomains)
    .where(and(eq(schema.orgDomains.orgId, orgId), isNotNull(schema.orgDomains.verifiedAt)))
    .orderBy(schema.orgDomains.domain);
  return {
    requireSso: org.requireSso,
    oidcAvailable: oidcConfigured(),
    verifiedDomains: verified.map((row) => row.domain),
  };
}

/**
 * Turn require-SSO on or off. Only an owner can, and turning it on needs an owner signed in through OpenID
 * Connect right now, at least one verified domain, and OpenID Connect configured. Turning it off needs none of that.
 */
export async function setRequireSso(
  actorId: string,
  orgId: string,
  requireSso: boolean,
  options: { viaOidc: boolean },
  now = new Date(),
): Promise<void> {
  await assertOrgRole(actorId, orgId, "owner");
  const db = await getDb();
  if (requireSso) {
    if (!oidcConfigured()) {
      throw new HttpError(409, "Sign-in with an OpenID Connect provider is not set up on this Egg.", "conflict");
    }
    if (!options.viaOidc) {
      throw new HttpError(403, "Sign in with your organization's OpenID Connect provider, then turn this on.", "sso_reauth_required");
    }
    const verified = await db.select({ domain: schema.orgDomains.domain }).from(schema.orgDomains)
      .where(and(eq(schema.orgDomains.orgId, orgId), isNotNull(schema.orgDomains.verifiedAt)));
    if (verified.length === 0) throw new HttpError(409, "Verify at least one email domain before requiring SSO.", "conflict");
    // Members on a domain the provider sign-in refuses would have no way in at all.
    const allowed = parseAllowedDomains(config().AUTH_OIDC_ALLOWED_DOMAINS);
    const refused = verified.map((row) => row.domain).filter((domain) => allowed.length > 0 && !allowed.includes(domain));
    if (refused.length > 0) {
      throw new HttpError(
        409,
        `OpenID Connect sign-in only admits ${allowed.join(", ")}. Add ${refused.join(", ")} to AUTH_OIDC_ALLOWED_DOMAINS first.`,
        "conflict",
      );
    }
    await assertNobodyStranded(orgId, verified.map((row) => row.domain));
  }
  await db.update(schema.organizations).set({ requireSso, updatedAt: now }).where(eq(schema.organizations.id, orgId));
  await audit(actorId, "org.sso.require", orgId, { enabled: requireSso }, { level: "organization", orgId });
}

/**
 * True when this account must sign in through OpenID Connect: it is a member of an organization that requires
 * SSO, and its email is on a domain that organization has verified. Instance administrators are exempt.
 */
export async function ssoRequiredFor(userId: string, email: string | null): Promise<boolean> {
  if (process.env[SSO_BREAK_GLASS_ENV] === "1") return false;
  if (!oidcConfigured()) return false;
  const at = email ? email.lastIndexOf("@") : -1;
  if (!email || at < 1) return false;
  const domain = email.slice(at + 1).trim().toLowerCase();
  const db = await getDb();
  const hit = await db.select({ orgId: schema.orgMembers.orgId }).from(schema.orgMembers)
    .innerJoin(schema.organizations, eq(schema.organizations.id, schema.orgMembers.orgId))
    .innerJoin(schema.orgDomains, and(
      eq(schema.orgDomains.orgId, schema.organizations.id),
      eq(schema.orgDomains.domain, domain),
      isNotNull(schema.orgDomains.verifiedAt),
    ))
    .where(and(eq(schema.orgMembers.userId, userId), eq(schema.organizations.requireSso, true)))
    .limit(1).get();
  if (!hit) return false;
  return !(await isInstanceAdmin(userId));
}

/** Every sign-in except the instance's OpenID Connect provider goes through this before a session exists. */
export async function assertSignInAllowed(userId: string, email: string | null, viaOidc: boolean): Promise<void> {
  if (viaOidc) return;
  if (await ssoRequiredFor(userId, email)) {
    throw new HttpError(
      403,
      "Your organization requires signing in with its OpenID Connect provider. Use that sign-in instead.",
      "sso_required",
    );
  }
}
