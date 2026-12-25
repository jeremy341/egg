import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { deleteAccount } from "@/server/account";
import { requestAccountCleanup } from "@/server/cleanup";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { createOrganization } from "@/server/organizations";
import { useFreshDb } from "@/server/test/db";
import {
  ACCOUNT_EXPORT_USER_ID_TABLES,
  ACCOUNT_EXPORT_EXCLUDED_USER_ID_TABLES,
} from "@/server/account-export";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
beforeAll(async () => { ctx = await useFreshDb(); });
afterAll(async () => { await ctx.cleanup(); });

describe("account deletion cleanup", () => {
  it("removes the account's rows and email codes without deleting another person's data", async () => {
    const user = await upsertUser({ id: "delete:owner", name: "Delete Owner", email: "owner@example.test", slackId: null });
    const other = await upsertUser({ id: "delete:other", name: "Other Member", email: "other@example.test", slackId: null });
    const { id: orgId } = await createOrganization(user.id, "Shared team");
    await ctx.db.insert(schema.orgMembers).values({ orgId, userId: other.id, role: "member", createdAt: new Date() });
    const now = new Date();
    await ctx.db.insert(schema.servers).values([
      {
        id: "delete-server-owner", userId: user.id, nestUsername: "delete-owner", host: "owner.nest.test",
        port: 22, publicKey: "ssh-rsa owner-public", privateKeyEnc: "owner-private", keyFingerprint: "owner-fingerprint",
        status: "connected", createdAt: now,
      },
      {
        id: "delete-server-other", userId: other.id, nestUsername: "delete-other", host: "other.nest.test",
        port: 22, publicKey: "ssh-rsa other-public", privateKeyEnc: "other-private", keyFingerprint: "other-fingerprint",
        status: "connected", createdAt: now,
      },
    ]);
    await ctx.db.insert(schema.providerConnections).values({
      id: "delete-provider", userId: user.id, provider: "gitlab", label: "GitLab", host: "gitlab.example.test",
      tokenEnc: "provider-token", createdAt: now,
    });
    await ctx.db.insert(schema.registryCredentials).values({
      id: "delete-registry", userId: user.id, host: "registry.example.test", usernameEnc: "username",
      passwordEnc: "password", createdAt: now, updatedAt: now,
    });
    await ctx.db.insert(schema.projects).values([
      {
        id: "delete-project-owner", userId: user.id, serverId: "delete-server-owner", slug: "owner-app", name: "Owner App",
        repoUrl: "https://github.com/owner/app.git", runtime: "node", port: 3000,
        providerConnectionId: "delete-provider", registryCredentialId: "delete-registry", orgId, createdAt: now, updatedAt: now,
      },
      {
        id: "delete-project-other", userId: other.id, serverId: "delete-server-other", slug: "other-app", name: "Other App",
        repoUrl: "https://github.com/other/app.git", runtime: "node", port: 3001, orgId, createdAt: now, updatedAt: now,
      },
    ]);
    await ctx.db.insert(schema.publicOAuthClients).values({
      id: "delete-public-client", name: "Test MCP", redirectUris: "[]", createdAt: now,
    });
    await ctx.db.insert(schema.graftAnnouncements).values({
      id: "delete-announcement", title: "Notice", body: "Body", createdBy: other.id, createdAt: now, updatedAt: now,
    });
    await ctx.db.insert(schema.graftForumThreads).values({
      id: "delete-thread", category: "discussion", title: "Thread", body: "Body", authorId: other.id,
      createdAt: now, updatedAt: now,
    });

    await ctx.db.insert(schema.emailLoginCodes).values([
      { id: "owner-code", email: user.email!, codeHash: "owner-code-hash", expiresAt: new Date(Date.now() + 60_000), createdAt: new Date() },
      { id: "other-code", email: other.email!, codeHash: "other-code-hash", expiresAt: new Date(Date.now() + 60_000), createdAt: new Date() },
    ]);
    await ctx.db.insert(schema.signupInvites).values({
      id: "invite-created-by-owner", email: "invitee@example.test", tokenHash: "invite-hash",
      createdBy: user.id, createdAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
    });
    await ctx.db.insert(schema.loginLinks).values([
      { id: "link-for-owner", userId: user.id, tokenHash: "owner-link-hash", createdBy: user.id, createdAt: new Date(), expiresAt: new Date(Date.now() + 60_000) },
      { id: "link-for-other", userId: other.id, tokenHash: "other-link-hash", createdBy: user.id, createdAt: new Date(), expiresAt: new Date(Date.now() + 60_000) },
    ]);

    await ctx.db.insert(schema.apiTokens).values({
      id: "delete-api-token", userId: user.id, name: "CI", prefix: "egg_test", hash: "delete-api-hash",
      scopes: "[]", createdAt: now, expiresAt: new Date(now.getTime() + 86_400_000),
    });
    await ctx.db.insert(schema.apiTokens).values({
      id: "other-api-token", userId: other.id, name: "Other CI", prefix: "egg_other", hash: "other-api-hash",
      scopes: "[]", createdAt: now, expiresAt: new Date(now.getTime() + 86_400_000),
    });
    await ctx.db.insert(schema.oauthCodes).values({
      id: "delete-oauth-code", userId: user.id, clientId: "delete-public-client", scopes: "[]",
      redirectUri: "https://client.example.test/callback", codeChallenge: "challenge", createdAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
    });
    await ctx.db.insert(schema.sessions).values({
      id: "delete-session-hash", userId: user.id, createdAt: now, expiresAt: new Date(now.getTime() + 86_400_000),
      userAgent: "Test Browser",
    });
    await ctx.db.insert(schema.passkeys).values({
      id: "delete-passkey", userId: user.id, credentialId: "delete-credential-id", publicKey: "public-key",
      name: "Laptop", createdAt: now,
    });
    await ctx.db.insert(schema.passkeyChallenges).values({
      id: "delete-passkey-challenge", purpose: "reauth", challenge: "challenge", userId: user.id,
      sessionHash: "delete-session-hash", expiresAt: new Date(now.getTime() + 60_000),
    });
    await ctx.db.insert(schema.githubInstallations).values({ id: 72501, userId: user.id, accountLogin: "owner", accountType: "User", ownAccount: true, createdAt: now });
    await ctx.db.insert(schema.projectMembers).values({ projectId: "delete-project-other", userId: user.id, role: "member", createdAt: now });
    await ctx.db.insert(schema.sharedEnvSets).values({ id: "delete-env-set", userId: user.id, name: "Shared", createdAt: now, updatedAt: now });
    await ctx.db.insert(schema.sharedEnvVars).values({ id: "delete-env-var", setId: "delete-env-set", key: "SHARED_NAME", valueEnc: "value", createdAt: now });
    await ctx.db.insert(schema.sshKeys).values({
      id: "delete-ssh-key", userId: user.id, kind: "personal", name: "Personal", publicKey: "ssh-rsa public",
      privateKeyEnc: "private", fingerprint: "fingerprint", createdAt: now,
    });
    await ctx.db.insert(schema.domains).values({
      id: "delete-domain", userId: user.id, serverId: "delete-server-owner", projectId: "delete-project-owner",
      domain: "owner.example.test", port: 3000, createdAt: now, updatedAt: now,
    });
    await ctx.db.insert(schema.cleanupJobs).values({
      id: "delete-finished-cleanup", userId: user.id, scope: "account", requestedAt: now, notBefore: now,
      state: "done", updatedAt: now,
    });
    await ctx.db.insert(schema.cleanupOperations).values({ id: "delete-cleanup-operation", userId: user.id, serverId: "delete-server-owner", openedAt: now });
    await ctx.db.insert(schema.userPreferences).values({ userId: user.id, updatedAt: now });
    await ctx.db.insert(schema.userThemes).values({ id: "delete-theme", userId: user.id, name: "Custom", scheme: "dark", tokens: "{}", createdAt: now, updatedAt: now });
    await ctx.db.insert(schema.projectTrash).values({
      projectId: "delete-trash", userId: user.id, name: "Trash", slug: "trash", serverId: "deleted-server",
      payload: "{}", deletedAt: now, purgeAt: new Date(now.getTime() + 86_400_000),
    });
    await ctx.db.insert(schema.notificationDestinations).values({
      id: "delete-destination", userId: user.id, name: "Alerts", kind: "slack", targetEnc: "sealed", host: "hooks.slack.test",
      createdAt: now, updatedAt: now,
    });
    await ctx.db.insert(schema.webhooks).values({
      id: "delete-webhook", userId: user.id, url: "https://hooks.example.test", secretEnc: "sealed", events: "[]",
      createdAt: now, updatedAt: now,
    });
    await ctx.db.insert(schema.localAuthCredentials).values({
      id: "delete-credential", userId: user.id, passwordHash: "password-hash", recoveryKeyHash: "recovery-hash",
      createdAt: now, updatedAt: now,
    });
    await ctx.db.insert(schema.instanceAdmins).values([
      { userId: user.id, grantedBy: other.id, grantedAt: now },
      { userId: other.id, grantedAt: now },
    ]);
    await ctx.db.insert(schema.adoptionPlans).values({
      id: "delete-adoption", userId: user.id, projectId: "delete-project-owner", payloadEnc: "sealed", createdAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
    });
    await ctx.db.insert(schema.oauthClients).values({
      id: "delete-oauth-client", userId: user.id, name: "CLI", clientId: "eggcli_delete", clientSecretHash: "client-secret-hash",
      redirectUris: "[]", scopes: "[]", createdAt: now,
    });
    await ctx.db.insert(schema.oauthGrants).values({
      id: "delete-oauth-grant", clientId: "eggcli_delete", userId: user.id, codeHash: "code-hash",
      scopes: "[]", codeChallenge: "challenge", redirectUri: "https://client.example.test/callback",
      expiresAt: new Date(now.getTime() + 60_000),
    });
    await ctx.db.insert(schema.oauthTokens).values({
      id: "delete-oauth-token", clientId: "eggcli_delete", userId: user.id, tokenHash: "oauth-token-hash",
      scopes: "[]", createdAt: now, expiresAt: new Date(now.getTime() + 86_400_000),
    });
    await ctx.db.insert(schema.oauthRefreshTokens).values({
      id: "delete-oauth-refresh", familyId: "delete-family", clientId: "eggcli_delete", userId: user.id,
      tokenHash: "refresh-token-hash", scopes: "[]", createdAt: now, expiresAt: new Date(now.getTime() + 86_400_000),
    });
    await ctx.db.insert(schema.graftAnnouncementDismissals).values([
      { announcementId: "delete-announcement", userId: user.id, dismissedAt: now },
      { announcementId: "delete-announcement", userId: other.id, dismissedAt: now },
    ]);
    await ctx.db.insert(schema.graftForumVotes).values([
      { threadId: "delete-thread", userId: user.id, createdAt: now },
      { threadId: "delete-thread", userId: other.id, createdAt: now },
    ]);
    await ctx.db.insert(schema.graftGreenhouseWorkspaces).values({
      id: "delete-workspace", userId: user.id, projectId: "delete-project-owner", title: "Plan", goal: "Goal",
      createdAt: now, updatedAt: now,
    });
    await ctx.db.insert(schema.statusPageCollections).values({ id: "delete-status-collection", userId: user.id, name: "Services", createdAt: now, updatedAt: now });
    await ctx.db.insert(schema.statusPageCollectionMembers).values({ collectionId: "delete-status-collection", projectId: "delete-project-other", position: 0 });
    await ctx.db.insert(schema.auditLog).values({
      userId: other.id, action: "org.member.add", target: user.id, level: "organization", orgId, at: now,
    });
    await ctx.db.insert(schema.idempotencyKeys).values(["delete-api-token", "delete-oauth-token", "other-api-token"].map((scope) => ({
      scope, key: "delete-key", claimId: "claim", fingerprint: "fingerprint", state: "done" as const,
      body: "{}", headers: "[]", sensitive: false, createdAt: now, expiresAt: new Date(now.getTime() + 86_400_000),
    })));

    await deleteAccount(user.id, user.name, user.name);

    const userIdTables = [
      ...Object.values(ACCOUNT_EXPORT_USER_ID_TABLES),
      ...Object.values(ACCOUNT_EXPORT_EXCLUDED_USER_ID_TABLES).map((entry) => entry.table),
    ];
    for (const tableName of userIdTables) {
      const rows = await ctx.db.all<{ count: number }>(sql`
        SELECT COUNT(*) AS count FROM ${sql.raw(tableName)} WHERE user_id = ${user.id}
      `);
      expect(Number(rows[0]?.count ?? 0), tableName).toBe(0);
    }

    expect(await ctx.db.select().from(schema.emailLoginCodes).where(eq(schema.emailLoginCodes.email, user.email!))).toHaveLength(0);
    expect(await ctx.db.select().from(schema.emailLoginCodes).where(eq(schema.emailLoginCodes.email, other.email!))).toHaveLength(1);
    const invite = await ctx.db.select().from(schema.signupInvites).where(eq(schema.signupInvites.id, "invite-created-by-owner")).get();
    expect(invite).toMatchObject({ email: "invitee@example.test", createdBy: null });
    expect(await ctx.db.select().from(schema.loginLinks).where(eq(schema.loginLinks.id, "link-for-owner"))).toHaveLength(0);
    const otherLink = await ctx.db.select().from(schema.loginLinks).where(eq(schema.loginLinks.id, "link-for-other")).get();
    expect(otherLink).toMatchObject({ userId: other.id, createdBy: "deleted" });

    const organization = await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId)).get();
    expect(organization?.ownerId).toBe(other.id);
    expect(await ctx.db.select().from(schema.orgMembers).where(eq(schema.orgMembers.userId, other.id))).toHaveLength(1);
    expect(await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, "delete-project-other"))).toHaveLength(1);
    expect(await ctx.db.select().from(schema.apiTokens).where(eq(schema.apiTokens.id, "other-api-token"))).toHaveLength(1);
    expect(await ctx.db.select().from(schema.graftAnnouncementDismissals).where(eq(schema.graftAnnouncementDismissals.userId, other.id))).toHaveLength(1);
    expect(await ctx.db.select().from(schema.graftForumVotes).where(eq(schema.graftForumVotes.userId, other.id))).toHaveLength(1);
    expect(await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.userId, other.id))).toMatchObject([{ target: "Deleted account" }]);
    expect(await ctx.db.select().from(schema.idempotencyKeys).where(eq(schema.idempotencyKeys.scope, "delete-api-token"))).toHaveLength(0);
    expect(await ctx.db.select().from(schema.idempotencyKeys).where(eq(schema.idempotencyKeys.scope, "delete-oauth-token"))).toHaveLength(0);
    expect(await ctx.db.select().from(schema.idempotencyKeys).where(eq(schema.idempotencyKeys.scope, "other-api-token"))).toHaveLength(1);
  });

  it("deletes an organization when its departing owner has no successor", async () => {
    const user = await upsertUser({ id: "delete:solo-owner", name: "Solo Owner", email: null, slackId: null });
    const { id: orgId } = await createOrganization(user.id, "Solo team");

    await deleteAccount(user.id, user.name, user.name);

    expect(await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId))).toHaveLength(0);
    expect(await ctx.db.select().from(schema.users).where(eq(schema.users.id, user.id))).toHaveLength(0);
  });
});

describe("organizations of a deleted owner", () => {
  const now = new Date("2026-12-01T00:00:00Z");

  async function person(id: string) {
    return (await upsertUser({ id, name: id, email: null, slackId: null })).id;
  }

  async function appIn(orgId: string, userId: string, id: string) {
    await ctx.db.insert(schema.servers).values({
      id: `server-${id}`, userId, nestUsername: id, host: `${id}.nest.test`, publicKey: "key",
      privateKeyEnc: "sealed", keyFingerprint: "fp", createdAt: now,
    });
    await ctx.db.insert(schema.projects).values({
      id, userId, serverId: `server-${id}`, slug: id, name: id, repoUrl: "https://github.com/a/b",
      runtime: "node", port: 3000, orgId, createdAt: now, updatedAt: now,
    });
  }

  const ownerOfOrg = async (orgId: string) =>
    (await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId)).get())?.ownerId;

  it("deletes a sole member together with an organization that holds projects", async () => {
    const owner = await person("solo-owner");
    const former = await person("solo-former");
    const { id: orgId } = await createOrganization(owner, "Solo team");
    await appIn(orgId, owner, "solo-own-app");
    // An app whose owner is no longer a member must survive, detached.
    await appIn(orgId, former, "solo-former-app");

    await deleteAccount(owner, "solo-owner", "solo-owner");

    expect(await ownerOfOrg(orgId)).toBeUndefined();
    const projects = await ctx.db.select().from(schema.projects);
    expect(projects.find((p) => p.id === "solo-own-app")).toBeUndefined();
    expect(projects.find((p) => p.id === "solo-former-app")).toMatchObject({ orgId: null });
  });

  it("hands the organization to an admin before a member, and never to a guest", async () => {
    const owner = await person("rank-owner");
    const guest = await person("rank-guest");
    const member = await person("rank-member");
    const admin = await person("rank-admin");
    const { id: orgId } = await createOrganization(owner, "Ranked");
    await ctx.db.insert(schema.orgMembers).values([
      { orgId, userId: guest, role: "guest", createdAt: new Date(now.getTime() + 1) },
      { orgId, userId: member, role: "member", createdAt: new Date(now.getTime() + 2) },
      { orgId, userId: admin, role: "admin", createdAt: new Date(now.getTime() + 3) },
    ]);

    await deleteAccount(owner, "rank-owner", "rank-owner");

    expect(await ownerOfOrg(orgId)).toBe(admin);
  });

  it("refuses to delete the account while only guests would be left", async () => {
    const owner = await person("guest-owner");
    const guest = await person("guest-only");
    const { id: orgId } = await createOrganization(owner, "Guest house");
    await ctx.db.insert(schema.orgMembers).values({ orgId, userId: guest, role: "guest", createdAt: now });

    await expect(deleteAccount(owner, "guest-owner", "guest-owner")).rejects.toMatchObject({
      status: 409, message: expect.stringContaining("Guest house"),
    });
    // Cleanup must be refused too, before it removes anything from a server.
    await expect(requestAccountCleanup(owner, "guest-owner", "guest-owner")).rejects.toMatchObject({ status: 409 });
    expect(await ownerOfOrg(orgId)).toBe(owner);
    expect(await ctx.db.select().from(schema.users).where(eq(schema.users.id, owner)).get()).toBeTruthy();
  });
});
