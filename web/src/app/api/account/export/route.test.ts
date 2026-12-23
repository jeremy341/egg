import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { authed } from "@/server/http";
import { createSession, upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";
import { GET } from "@/app/api/account/export/route";

vi.mock("@/server/http", async (original) => ({
  ...(await original<typeof import("@/server/http")>()),
  authed: vi.fn(),
}));

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
beforeAll(async () => { ctx = await useFreshDb(); });
afterAll(async () => { await ctx.cleanup(); });
beforeEach(() => { rateLimiter().clear(); });

async function signedInPerson(id: string, fresh = true) {
  const user = await upsertUser({ id: `ident!${id}`, name: "Export Person", email: `${id}@example.test`, slackId: null });
  const session = await createSession(user.id, "Firefox/130 on Linux", undefined, { freshAuth: fresh });
  vi.mocked(authed).mockReset().mockResolvedValue(user);
  return { user, token: session.token };
}

function request(token: string) {
  return new NextRequest("https://egg.example.test/api/account/export", {
    headers: { cookie: `egg_session=${token}` },
  });
}

describe("GET /api/account/export", () => {
  it("requires a fresh sign-in", async () => {
    const { token } = await signedInPerson("stale", false);
    const response = await GET(request(token), undefined);

    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe("reauth_required");
  });

  it("streams one private JSON document containing only the signed-in user's safe data", async () => {
    const { user, token } = await signedInPerson("private");
    const now = new Date("2026-12-16T12:00:00.000Z");
    const secret = {
      sealedKey: "sealed-server-key-value",
      serverPublicKey: "ssh-ed25519 public-server-key",
      serverFingerprint: "SHA256:server-fingerprint",
      tokenHash: "personal-token-hash-value",
      tokenPrefix: "egg_secret_prefix",
      passwordHash: "password-hash-value",
      recoveryKeyHash: "recovery-key-hash-value",
      envValue: "environment-variable-value",
      webhookUrl: "https://hooks.example.test/private/path?token=webhook-url-value",
      providerToken: "provider-token-value",
      registryPassword: "registry-password-value",
      oauthTokenHash: "oauth-token-hash-value",
      buildArgument: "build-argument-secret-value",
    };

    await ctx.db.insert(schema.servers).values({
      id: "server-private",
      userId: user.id,
      nestUsername: "egg-private",
      host: "nest.example.test",
      port: 2222,
      publicKey: "ssh-ed25519 public-server-key",
      privateKeyEnc: secret.sealedKey,
      keyFingerprint: "SHA256:server-fingerprint",
      status: "connected",
      createdAt: now,
    });
    await ctx.db.insert(schema.providerConnections).values({
      id: "provider-private", userId: user.id, provider: "gitlab", label: "GitLab",
      host: "gitlab.example.test", tokenEnc: secret.providerToken, createdAt: now,
    });
    await ctx.db.insert(schema.registryCredentials).values({
      id: "registry-private", userId: user.id, host: "registry.example.test",
      usernameEnc: "registry-user-value", passwordEnc: secret.registryPassword, createdAt: now, updatedAt: now,
    });
    await ctx.db.insert(schema.projects).values({
      id: "project-private", userId: user.id, serverId: "server-private", slug: "private-app", name: "Private App",
      repoFullName: "person/private-app", repoUrl: "https://github.com/person/private-app.git", runtime: "node", port: 3000,
      providerConnectionId: "provider-private", providerWebhookSecretEnc: "project-provider-secret",
      registryCredentialId: "registry-private", buildArgs: JSON.stringify({ API_TOKEN: secret.buildArgument }),
      hookHash: "project-hook-hash", notifyUrlEnc: secret.webhookUrl, analyticsKey: "analytics-secret",
      statusKey: "status-page-secret", createdAt: now, updatedAt: now,
    });
    await ctx.db.insert(schema.envVars).values({
      id: "env-private", projectId: "project-private", key: "DATABASE_URL", valueEnc: secret.envValue, createdAt: now,
    });
    await ctx.db.insert(schema.sharedEnvSets).values({
      id: "env-set-private", userId: user.id, name: "Shared", createdAt: now, updatedAt: now,
    });
    await ctx.db.insert(schema.sharedEnvVars).values({
      id: "shared-env-private", setId: "env-set-private", key: "SHARED_API_KEY", valueEnc: secret.envValue, createdAt: now,
    });
    await ctx.db.insert(schema.deployments).values({
      id: "deployment-private", projectId: "project-private", env: "production", source: "manual",
      branch: "main", state: "ready", commitSha: "abcdef123456", port: 3000, releaseId: "release-private", createdAt: now,
    });
    await ctx.db.insert(schema.domains).values({
      id: "domain-private", userId: user.id, serverId: "server-private", projectId: "project-private",
      domain: "app.example.test", port: 3000, status: "valid", createdAt: now, updatedAt: now,
    });
    await ctx.db.insert(schema.apiTokens).values({
      id: "api-token-private", userId: user.id, name: "CI", prefix: "egg_secret_prefix",
      hash: secret.tokenHash, scopes: '["projects:read"]', createdAt: now, expiresAt: new Date(now.getTime() + 86_400_000),
    });
    await ctx.db.insert(schema.notificationDestinations).values({
      id: "destination-private", userId: user.id, name: "Deploy alerts", kind: "slack",
      targetEnc: JSON.stringify({ url: secret.webhookUrl }), host: "hooks.slack.example.test", createdAt: now, updatedAt: now,
    });
    await ctx.db.insert(schema.webhooks).values({
      id: "webhook-private", userId: user.id, projectId: "project-private", url: secret.webhookUrl,
      secretEnc: "webhook-signing-secret", events: '["deployment.succeeded"]', createdAt: now, updatedAt: now,
    });
    await ctx.db.insert(schema.localAuthCredentials).values({
      id: "credential-private", userId: user.id, passwordHash: secret.passwordHash, recoveryKeyHash: secret.recoveryKeyHash,
      createdAt: now, updatedAt: now,
    });
    await ctx.db.insert(schema.oauthTokens).values({
      id: "oauth-private", clientId: "client-private", userId: user.id, tokenHash: secret.oauthTokenHash,
      scopes: '["projects:read"]', createdAt: now, expiresAt: new Date(now.getTime() + 86_400_000),
    });
    await ctx.db.insert(schema.auditLog).values({
      userId: user.id, action: "auth.reauth", target: null,
      meta: JSON.stringify({ safe: "retained", webhookUrl: secret.webhookUrl, apiToken: secret.tokenHash }),
      level: "app", at: now,
    });
    const other = await upsertUser({ id: "ident!other-private", name: "Other Person", email: "other-private@example.test", slackId: null });
    await ctx.db.insert(schema.apiTokens).values({
      id: "api-token-other", userId: other.id, name: "Other CI", prefix: "other_prefix", hash: "other-token-hash",
      scopes: "[]", createdAt: now, expiresAt: new Date(now.getTime() + 86_400_000),
    });

    const response = await GET(request(token), undefined);
    const body = await response.text();
    const data = JSON.parse(body);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("content-disposition")).toContain("attachment");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.body).toBeTruthy();
    expect(data.schemaVersion).toBe(1);
    expect(data.profile).toMatchObject({ id: user.id, name: user.name, email: user.email, signInKind: "hackclub" });
    expect(data.servers[0]).toMatchObject({ id: "server-private", host: "nest.example.test", port: 2222, nestUsername: "egg-private", status: "connected" });
    expect(data.servers[0]).not.toHaveProperty("privateKeyEnc");
    expect(data.projects[0].settings).not.toHaveProperty("buildArgs");
    expect(data.projects[0]).toMatchObject({ id: "project-private", slug: "private-app", name: "Private App", repo: "person/private-app", branch: "main", runtime: "node" });
    expect(data.environmentVariables).toContainEqual(expect.objectContaining({ projectId: "project-private", name: "DATABASE_URL" }));
    expect(data.environmentVariables).toContainEqual(expect.objectContaining({ setId: "env-set-private", setName: "Shared", name: "SHARED_API_KEY" }));
    for (const variable of data.environmentVariables) expect(variable).not.toHaveProperty("value");
    expect(data.deployments[0]).toMatchObject({ id: "deployment-private", status: "ready", commit: "abcdef123456" });
    expect(data.domains[0]).toMatchObject({ domain: "app.example.test", status: "valid" });
    expect(data.apiTokens[0]).toMatchObject({ id: "api-token-private", name: "CI", scopes: ["projects:read"] });
    expect(data.apiTokens[0]).not.toHaveProperty("hash");
    expect(data.apiTokens[0]).not.toHaveProperty("prefix");
    expect(data.notificationSettings.destinations[0]).toMatchObject({ destination: "••••.example.test" });
    expect(data.sessions[0]).toMatchObject({ userAgent: "Firefox/130 on Linux" });
    expect(data.sessions[0].handle).toMatch(/^[a-f0-9]{24}$/);
    expect(data.auditEntries.some((entry: { action: string }) => entry.action === "account.export")).toBe(true);
    expect(body).not.toContain("Other Person");
    expect(body).not.toContain("Other CI");
    for (const value of Object.values(secret)) expect(body).not.toContain(value);
  });

  it("limits downloads with the existing export allowance", async () => {
    const { token } = await signedInPerson("limited");
    let response: Response | undefined;
    for (let i = 0; i < 11; i++) response = await GET(request(token), undefined);

    expect(response?.status).toBe(429);
    expect(response?.headers.get("retry-after")).toBeTruthy();
  });
});
