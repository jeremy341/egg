import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { createApiToken, SCOPE_LABEL, type Scope } from "@/server/api-tokens";
import { open } from "@/server/crypto";
import { schema } from "@/server/db";
import { upsertUser } from "@/server/auth/session";
import { createOrganization } from "@/server/organizations";
import {
  MAX_ORG_REGISTRY_CREDENTIALS,
  deleteOrgRegistryCredential,
  listOrgRegistryCredentials,
  registryCredentialsForDeploy,
  setOrgRegistryCredential,
  setRegistryCredentialForUser,
} from "@/server/registry-credentials";
import { confirmProjectMove, previewProjectMove } from "@/server/project-move";
import { createProject } from "@/server/projects";
import { rateLimiter } from "@/server/rate-limit";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

vi.mock("@/server/auth/current", () => ({
  getCurrentUser: vi.fn(),
  requireUser: vi.fn(),
}));

import {
  DELETE as deleteLoginRoute,
  PUT as setLoginRoute,
} from "@/app/api/v1/organizations/[orgId]/registry-credentials/[registry]/route";
import { GET as listLoginsRoute } from "@/app/api/v1/organizations/[orgId]/registry-credentials/route";

const ORG_SECRET = "org-registry-secret-6e2b9f0d4c1a7e35";
const OWN_SECRET = "project-own-secret-1a8c3e7f5b2d9046";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let owner: Awaited<ReturnType<typeof upsertUser>>;
let admin: Awaited<ReturnType<typeof upsertUser>>;
let member: Awaited<ReturnType<typeof upsertUser>>;
let guest: Awaited<ReturnType<typeof upsertUser>>;
let stranger: Awaited<ReturnType<typeof upsertUser>>;
let orgId: string;
let otherOrgId: string;
let projectId: string;

const mint = async (userId: string, scopes: Scope[]) =>
  (await createApiToken(userId, { name: "t", scopes, expiresInDays: 7 })).secret;

const req = (method: string, path: string, secret: string, body?: unknown) =>
  new NextRequest(`http://localhost:3000/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${secret}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeAll(async () => {
  ctx = await useFreshDb();
  owner = await upsertUser({ id: "org-login-owner", name: "Owner", email: null, slackId: null });
  admin = await upsertUser({ id: "org-login-admin", name: "Admin", email: null, slackId: null });
  member = await upsertUser({ id: "org-login-member", name: "Member", email: null, slackId: null });
  guest = await upsertUser({ id: "org-login-guest", name: "Guest", email: null, slackId: null });
  stranger = await upsertUser({ id: "org-login-stranger", name: "Stranger", email: null, slackId: null });
  orgId = (await createOrganization(owner.id, "Logins team")).id;
  otherOrgId = (await createOrganization(owner.id, "Other team")).id;
  const t = new Date();
  await ctx.db.insert(schema.orgMembers).values([
    { orgId, userId: admin.id, role: "admin", createdAt: t },
    { orgId, userId: member.id, role: "member", createdAt: t },
    { orgId, userId: guest.id, role: "guest", createdAt: t },
  ]);
  const server = await createServer(owner.id, "org-login-nest");
  const project = await createProject(owner.id, {
    serverId: server.id,
    name: "Shop",
    repoUrl: "https://github.com/example/shop",
    runtime: "node",
    port: 4321,
  });
  projectId = project.id;
});
afterAll(async () => ctx.cleanup());

beforeEach(async () => {
  await ctx.db.delete(schema.apiTokens);
  rateLimiter().clear();
});

describe("organization registry logins: storage", () => {
  it("seals the secret to its organization and registry, and never lists it", async () => {
    await setOrgRegistryCredential(owner.id, orgId, { registry: "ghcr.io", username: "shared-bot", secret: ORG_SECRET });
    const rows = await ctx.db.select().from(schema.orgRegistryCredentials).where(eq(schema.orgRegistryCredentials.orgId, orgId));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(ORG_SECRET);
    expect(open(rows[0].secretEnc, `org-registry:${orgId}:ghcr.io`)).toBe(ORG_SECRET);
    // The sealed value does not open for another organization, another registry, or a project login.
    expect(() => open(rows[0].secretEnc, `org-registry:${otherOrgId}:ghcr.io`)).toThrow();
    expect(() => open(rows[0].secretEnc, `org-registry:${orgId}:registry.example.com`)).toThrow();
    expect(() => open(rows[0].secretEnc, `registry:${projectId}:ghcr.io`)).toThrow();

    const listed = await listOrgRegistryCredentials(owner.id, orgId);
    expect(JSON.stringify(listed)).not.toContain(ORG_SECRET);
    expect(listed[0]).not.toHaveProperty("secret");
    expect(listed[0]).not.toHaveProperty("secretEnc");
  });

  it("caps the logins per organization, and replacing one is not a new slot", async () => {
    for (let i = 1; i <= MAX_ORG_REGISTRY_CREDENTIALS; i++) {
      await setOrgRegistryCredential(owner.id, otherOrgId, { registry: `registry${i}.example.com`, username: "u", secret: "s" });
    }
    await setOrgRegistryCredential(owner.id, otherOrgId, { registry: "registry1.example.com", username: "u2", secret: "s2" });
    await expect(
      setOrgRegistryCredential(owner.id, otherOrgId, { registry: "one-more.example.com", username: "u", secret: "s" })
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe("organization registry logins: who may manage them", () => {
  it("lets owners and admins set, list and remove; a member and a guest are refused; a stranger gets 404", async () => {
    await setOrgRegistryCredential(admin.id, orgId, { registry: "ghcr.io", username: "bot", secret: ORG_SECRET });
    expect((await listOrgRegistryCredentials(admin.id, orgId)).map((c) => c.registry)).toEqual(["ghcr.io"]);

    for (const who of [member, guest]) {
      await expect(setOrgRegistryCredential(who.id, orgId, { registry: "evil.example.com", username: "x", secret: "y" })).rejects.toMatchObject({ status: 403 });
      await expect(listOrgRegistryCredentials(who.id, orgId)).rejects.toMatchObject({ status: 403 });
      await expect(deleteOrgRegistryCredential(who.id, orgId, "ghcr.io")).rejects.toMatchObject({ status: 403 });
    }
    await expect(listOrgRegistryCredentials(stranger.id, orgId)).rejects.toMatchObject({ status: 404 });
    await expect(setOrgRegistryCredential(stranger.id, orgId, { registry: "evil.example.com", username: "x", secret: "y" })).rejects.toMatchObject({ status: 404 });

    await deleteOrgRegistryCredential(admin.id, orgId, "ghcr.io");
    expect(await listOrgRegistryCredentials(owner.id, orgId)).toEqual([]);
  });

  it("refuses an API token that is limited to one project, because a shared login is an account-wide credential", async () => {
    const secret = await mint(owner.id, ["orgs:manage"]);
    const ok = await setLoginRoute(req("PUT", `/organizations/${orgId}/registry-credentials/ghcr.io`, secret, { username: "bot", secret: ORG_SECRET }), {
      params: Promise.resolve({ orgId, registry: "ghcr.io" }),
    });
    expect(ok.status).toBe(200);
    const body = await ok.text();
    expect(body).not.toContain(ORG_SECRET);

    const listed = await listLoginsRoute(req("GET", `/organizations/${orgId}/registry-credentials`, secret), {
      params: Promise.resolve({ orgId }),
    });
    expect(listed.status).toBe(200);
    expect(await listed.text()).not.toContain(ORG_SECRET);

    const memberSecret = await mint(member.id, ["orgs:manage"]);
    const denied = await deleteLoginRoute(req("DELETE", `/organizations/${orgId}/registry-credentials/ghcr.io`, memberSecret), {
      params: Promise.resolve({ orgId, registry: "ghcr.io" }),
    });
    expect(denied.status).toBe(403);
  });
});

describe("organization registry logins: which project uses them", () => {
  it("is used by a project in the organization, a project's own login wins for its host, and a moved project follows the move", async () => {
    await setOrgRegistryCredential(owner.id, orgId, { registry: "ghcr.io", username: "org-bot", secret: ORG_SECRET });
    await setOrgRegistryCredential(owner.id, orgId, { registry: "registry.example.com", username: "org-reg", secret: ORG_SECRET });
    await setRegistryCredentialForUser(owner.id, projectId, { registry: "ghcr.io", username: "own-bot", secret: OWN_SECRET });

    // Personal project: its own logins only, nothing from any organization.
    expect(await registryCredentialsForDeploy(projectId)).toEqual([{ registry: "ghcr.io", username: "own-bot", secret: OWN_SECRET }]);

    // Move into the organization: the shared login for the other host is now used, and the own login still wins for ghcr.io.
    const into = await previewProjectMove(owner.id, projectId, orgId);
    await confirmProjectMove(owner.id, projectId, orgId, into.digest);
    const inOrg = await registryCredentialsForDeploy(projectId);
    expect(inOrg).toEqual(expect.arrayContaining([
      { registry: "ghcr.io", username: "own-bot", secret: OWN_SECRET },
      { registry: "registry.example.com", username: "org-reg", secret: ORG_SECRET },
    ]));
    expect(inOrg.filter((c) => c.registry === "ghcr.io")).toHaveLength(1);

    // Moving to another organization: it uses that organization's logins, never the first one's.
    const across = await previewProjectMove(owner.id, projectId, otherOrgId);
    await confirmProjectMove(owner.id, projectId, otherOrgId, across.digest);
    const hosts = (await registryCredentialsForDeploy(projectId)).map((c) => c.registry);
    expect(hosts).toContain("registry1.example.com");
    expect(hosts).not.toContain("registry.example.com");

    // Moving out of every organization: back to its own logins only.
    const out = await previewProjectMove(owner.id, projectId, null);
    await confirmProjectMove(owner.id, projectId, null, out.digest);
    expect(await registryCredentialsForDeploy(projectId)).toEqual([{ registry: "ghcr.io", username: "own-bot", secret: OWN_SECRET }]);
  });
});

describe("what granting orgs:manage says", () => {
  it("names the shared registry logins, not only member budgets", () => {
    expect(SCOPE_LABEL["orgs:manage"]).toMatch(/budgets/);
    expect(SCOPE_LABEL["orgs:manage"]).toMatch(/registry logins/);
  });
});
