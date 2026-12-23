import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { resetConfigForTests } from "@/server/config";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { createProject, deployBranch } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import { appSecretCheck, backupCheck, instanceStatus } from "@/server/instance-status";
import { saveSmtpSettings } from "@/server/smtp";
import { ENDPOINTS } from "@/server/api-v1";
import { apiGetInstanceStatus } from "@/server/api-v1-instance-status";
import type { Principal } from "@/server/api-tokens";
import { MCP_ENDPOINTS } from "@/server/mcp";

const APP_SECRET_VALUE = "instance-health-app-secret-value-for-tests";
const LOCAL_SECRET_VALUE = "instance-health-local-mode-secret-for-tests";
const OIDC_SECRET_VALUE = "instance-health-oidc-secret-value";
const SMTP_SECRET_VALUE = "instance-health-smtp-password-value";
const WEBHOOK_SECRET_VALUE = "instance-health-webhook-secret-value";
const SETUP_SECRET_VALUE = "instance-health-setup-token-value";
const URL_SECRET_VALUE = "instance-health-webhook-url-key";

const optionalEnvKeys = ["EMAIL_WEBHOOK_URL", "EMAIL_WEBHOOK_SECRET", "SECURITY_EVENT_WEBHOOK_URL"] as const;
const originalOptionalEnv = new Map(optionalEnvKeys.map((key) => [key, process.env[key]]));

const doctorChecksUrl = new URL("../../scripts/doctor-checks.mjs", import.meta.url).href;
const doctorChecks = await import(doctorChecksUrl) as {
  checkProxy(input: { env: Record<string, string | undefined> }): { ok: boolean };
};

let ctx: Awaited<ReturnType<typeof useFreshDb>>;

beforeAll(async () => {
  ctx = await useFreshDb();
});

afterAll(async () => {
  await ctx.cleanup();
});

beforeEach(async () => {
  vi.unstubAllEnvs();
  for (const key of optionalEnvKeys) delete process.env[key];
  vi.stubEnv("APP_SECRET", APP_SECRET_VALUE);
  vi.stubEnv("LOCAL_MODE_SECRET", LOCAL_SECRET_VALUE);
  vi.stubEnv("APP_URL", "https://egg.example.test");
  vi.stubEnv("SIGNUP_MODE", "closed");
  vi.stubEnv("PASSWORD_ACCOUNTS", "1");
  vi.stubEnv("EMAIL_CODE_SIGNIN", "0");
  vi.stubEnv("AUTH_OIDC_ISSUER", "");
  vi.stubEnv("AUTH_OIDC_CLIENT_ID", "");
  vi.stubEnv("AUTH_OIDC_CLIENT_SECRET", "");
  vi.stubEnv("SETUP_TOKEN", "");
  vi.stubEnv("DEV_LOGIN", "0");
  vi.stubEnv("LOCAL_MODE", "0");
  vi.stubEnv("LOCAL_MODE_ALLOW_REMOTE", "0");
  vi.stubEnv("TRUST_PROXY", "1");
  vi.stubEnv("RUN_WORKER", "1");
  vi.stubEnv("SECURITY_REPORT_ADMIN_ID", "health-test-admin");
  resetConfigForTests();
  await ctx.db.delete(schema.jobs);
  await ctx.db.delete(schema.deployments);
  await ctx.db.delete(schema.projects);
  await ctx.db.delete(schema.servers);
  await ctx.db.delete(schema.smtpSettings);
  await ctx.db.delete(schema.instanceAdmins);
  await ctx.db.delete(schema.users);
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const key of optionalEnvKeys) {
    const value = originalOptionalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfigForTests();
});

async function check(id: string) {
  const found = (await instanceStatus()).find((entry) => entry.id === id);
  expect(found, `instance status includes ${id}`).toBeDefined();
  if (!found) throw new Error(`Missing instance status check: ${id}`);
  return found;
}

describe("instance status", () => {
  it("reports safe healthy paths for the current configuration", async () => {
    const checks = await instanceStatus();
    for (const id of ["sign-in-methods", "signup-policy", "app-url-https", "trust-proxy", "app-secret", "database-migrations", "mail-transport", "local-mode", "dev-login"]) {
      expect(checks.find((entry) => entry.id === id), id).toMatchObject({ status: "ok" });
    }
  });

  it("fails when no sign-in method is configured", async () => {
    vi.stubEnv("PASSWORD_ACCOUNTS", "0");
    resetConfigForTests();
    expect(await check("sign-in-methods")).toMatchObject({ status: "fail" });
  });

  it("reports configured sign-in methods without making an OIDC discovery request", async () => {
    vi.stubEnv("AUTH_OIDC_ISSUER", "https://login.example.test");
    vi.stubEnv("AUTH_OIDC_CLIENT_ID", "health-client");
    vi.stubEnv("AUTH_OIDC_CLIENT_SECRET", OIDC_SECRET_VALUE);
    resetConfigForTests();
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      expect(await check("sign-in-methods")).toMatchObject({ status: "ok" });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });

  it("warns when the instance is unclaimed and points to setup", async () => {
    vi.stubEnv("SECURITY_REPORT_ADMIN_ID", "");
    resetConfigForTests();
    expect(await check("signup-policy")).toMatchObject({
      status: "warn",
      detail: expect.stringMatching(/no administrator/i),
      fix: expect.stringContaining("/setup"),
    });
  });

  it("warns for open sign-ups and accepts a closed policy", async () => {
    vi.stubEnv("SIGNUP_MODE", "open");
    resetConfigForTests();
    expect(await check("signup-policy")).toMatchObject({ status: "warn" });

    vi.stubEnv("SIGNUP_MODE", "closed");
    resetConfigForTests();
    expect(await check("signup-policy")).toMatchObject({ status: "ok" });
  });

  it("warns for public HTTP APP_URL and accepts HTTPS or loopback HTTP", async () => {
    vi.stubEnv("APP_URL", "http://egg.example.test");
    resetConfigForTests();
    expect(await check("app-url-https")).toMatchObject({ status: "warn" });

    vi.stubEnv("APP_URL", "https://egg.example.test");
    resetConfigForTests();
    expect(await check("app-url-https")).toMatchObject({ status: "ok" });

    vi.stubEnv("APP_URL", "http://localhost:3000");
    resetConfigForTests();
    expect(await check("app-url-https")).toMatchObject({ status: "ok" });
  });

  it("matches the doctor's TRUST_PROXY rules for normalized values", async () => {
    for (const value of ["0", "false", " 1 ", "TRUE"]) {
      vi.stubEnv("TRUST_PROXY", value);
      resetConfigForTests();
      const expected = doctorChecks.checkProxy({ env: { TRUST_PROXY: value } }).ok ? "ok" : "warn";
      expect((await check("trust-proxy")).status, value).toBe(expected);
    }
  });

  it("checks APP_SECRET length without returning the secret", () => {
    vi.stubEnv("APP_SECRET", "known-short-secret-value");
    resetConfigForTests();
    expect(appSecretCheck("s".repeat(32))).toMatchObject({ status: "ok" });
    expect(appSecretCheck(process.env.APP_SECRET)).toMatchObject({ status: "fail" });
    expect(JSON.stringify(appSecretCheck(process.env.APP_SECRET))).not.toContain("known-short-secret-value");
  });

  it("recognizes recent active deployment leases and warns when the lease is stale", async () => {
    const user = await upsertUser({ id: "instance-health-worker", name: "Worker test", email: null, slackId: null });
    const server = await createServer(user.id, "instance-health-worker");
    const project = await createProject(user.id, {
      serverId: server.id,
      name: "Worker health",
      slug: "worker-health",
      repoUrl: "https://github.com/example/worker-health.git",
      runtime: "node",
      port: 3901,
    });
    const deployment = await deployBranch(user.id, project.id);
    const now = new Date();
    await ctx.db.update(schema.jobs).set({ state: "running", lockedBy: "health-worker", lockedAt: now })
      .where(eq(schema.jobs.deploymentId, deployment.id));

    vi.stubEnv("RUN_WORKER", "0");
    expect(await check("worker")).toMatchObject({ status: "ok" });

    await ctx.db.update(schema.jobs).set({ lockedAt: new Date(Date.now() - 2 * 60_000) })
      .where(eq(schema.jobs.deploymentId, deployment.id));
    expect(await check("worker")).toMatchObject({ status: "warn" });
  });

  it("warns when no recent worker lease is available whether embedded mode is on or off", async () => {
    for (const runWorker of ["0", "1"]) {
      vi.stubEnv("RUN_WORKER", runWorker);
      expect(await check("worker")).toMatchObject({
        status: "warn",
        detail: expect.stringMatching(/no recent/i),
      });
    }
  });

  it("reports the current database migrations and detects a missing migration record", async () => {
    const current = await check("database-migrations");
    expect(current, JSON.stringify(current)).toMatchObject({ status: "ok" });
    const migrations = readMigrationFiles({ migrationsFolder: `${process.cwd()}/drizzle` });
    const latest = Math.max(...migrations.map((migration) => migration.folderMillis));
    const latestRow = (await ctx.db.all<{ hash: string; created_at: number }>(sql`SELECT hash, created_at FROM __drizzle_migrations WHERE created_at = ${latest}`))[0];
    expect(latestRow).toBeDefined();
    await ctx.db.run(sql`DELETE FROM __drizzle_migrations WHERE created_at = ${latest}`);
    expect(await check("database-migrations")).toMatchObject({ status: "fail" });
    if (latestRow) {
      await ctx.db.run(sql`INSERT INTO __drizzle_migrations (hash, created_at) VALUES (${latestRow.hash}, ${latestRow.created_at})`);
    }
  });

  it("fails when email-code sign-in has no transport", async () => {
    vi.stubEnv("EMAIL_CODE_SIGNIN", "1");
    resetConfigForTests();
    expect(await check("mail-transport")).toMatchObject({ status: "fail" });
  });

  it("warns for invitation-only sign-up without mail and accepts SMTP or webhook mail", async () => {
    vi.stubEnv("SIGNUP_MODE", "invite_only");
    resetConfigForTests();
    expect(await check("mail-transport")).toMatchObject({ status: "warn" });

    await saveSmtpSettings({
      host: "smtp.example.test",
      port: 587,
      username: "health-smtp-user",
      fromAddress: "noreply@example.test",
      secure: false,
    });
    expect(await check("mail-transport")).toMatchObject({ status: "warn", detail: expect.stringContaining("no saved password") });
    vi.stubEnv("EMAIL_CODE_SIGNIN", "1");
    resetConfigForTests();
    expect(await check("mail-transport")).toMatchObject({ status: "fail", detail: expect.stringContaining("no saved password") });
    vi.stubEnv("EMAIL_CODE_SIGNIN", "0");
    resetConfigForTests();

    await saveSmtpSettings({
      host: "smtp.example.test",
      port: 587,
      username: "health-smtp-user",
      fromAddress: "noreply@example.test",
      secure: false,
      password: SMTP_SECRET_VALUE,
    });
    expect(await check("mail-transport")).toMatchObject({ status: "ok" });

    await ctx.db.delete(schema.smtpSettings);
    vi.stubEnv("EMAIL_WEBHOOK_URL", `https://mail.example.test/send?key=${URL_SECRET_VALUE}`);
    resetConfigForTests();
    expect(await check("mail-transport")).toMatchObject({ status: "ok" });
  });

  it("fails when LOCAL_MODE uses a remote APP_URL even with its config override", async () => {
    vi.stubEnv("PASSWORD_ACCOUNTS", "0");
    vi.stubEnv("LOCAL_MODE", "1");
    vi.stubEnv("LOCAL_MODE_ALLOW_REMOTE", "1");
    resetConfigForTests();
    expect(await check("local-mode")).toMatchObject({ status: "fail" });
  });

  it("fails for DEV_LOGIN in production", async () => {
    vi.stubEnv("DEV_LOGIN", "1");
    vi.stubEnv("NODE_ENV", "production");
    resetConfigForTests();
    expect(await check("dev-login")).toMatchObject({ status: "fail" });
  });

  it("warns when DEV_LOGIN is enabled outside production", async () => {
    vi.stubEnv("DEV_LOGIN", "1");
    vi.stubEnv("NODE_ENV", "development");
    resetConfigForTests();
    expect(await check("dev-login")).toMatchObject({ status: "warn" });
  });

  it("never returns configured secret values", async () => {
    vi.stubEnv("AUTH_OIDC_ISSUER", "https://login.example.test");
    vi.stubEnv("AUTH_OIDC_CLIENT_ID", "health-client");
    vi.stubEnv("AUTH_OIDC_CLIENT_SECRET", OIDC_SECRET_VALUE);
    vi.stubEnv("EMAIL_CODE_SIGNIN", "1");
    vi.stubEnv("SIGNUP_MODE", "invite_only");
    vi.stubEnv("EMAIL_WEBHOOK_URL", `https://mail.example.test/send?key=${URL_SECRET_VALUE}`);
    vi.stubEnv("EMAIL_WEBHOOK_SECRET", WEBHOOK_SECRET_VALUE);
    vi.stubEnv("SETUP_TOKEN", SETUP_SECRET_VALUE);
    resetConfigForTests();
    await saveSmtpSettings({
      host: "smtp.example.test",
      port: 587,
      username: "health-smtp-user",
      fromAddress: "noreply@example.test",
      secure: false,
      password: SMTP_SECRET_VALUE,
    });

    const checks = await instanceStatus();
    expect(checks.find((entry) => entry.id === "mail-transport")).toMatchObject({ status: "ok" });
    const body = JSON.stringify(checks);
    for (const secret of [APP_SECRET_VALUE, LOCAL_SECRET_VALUE, OIDC_SECRET_VALUE, SMTP_SECRET_VALUE, WEBHOOK_SECRET_VALUE, SETUP_SECRET_VALUE, URL_SECRET_VALUE]) {
      expect(body).not.toContain(secret);
    }
  });

  it("registers the administrator read operation in API v1 and MCP", () => {
    expect(ENDPOINTS.find((entry) => entry.id === "get_instance_status")).toMatchObject({
      method: "GET",
      scope: "projects:read",
      readOnly: true,
    });
    expect(MCP_ENDPOINTS.some((entry) => entry.id === "get_instance_status")).toBe(true);
  });

  it("keeps the API v1 health operation instance-admin only", async () => {
    const admin: Principal = { userId: "health-test-admin", tokenId: "health-token", scopes: ["projects:read"] };
    const other: Principal = { userId: "ordinary-user", tokenId: "ordinary-token", scopes: ["projects:read"] };
    expect((await apiGetInstanceStatus(admin)).checks.map((entry) => entry.id)).toContain("database-migrations");
    await expect(apiGetInstanceStatus(other)).rejects.toMatchObject({ status: 403 });
  });

  it("does not add the backup schedule check when it is absent from runtime config", async () => {
    expect((await instanceStatus()).some((entry) => entry.id === "backup-schedule")).toBe(false);
  });
});

describe("backup check", () => {
  const base = { intervalHours: 24, lastFailureAt: null };
  it("warns when automatic backups are off", () => {
    expect(backupCheck({ ...base, enabled: false, intervalHours: null, ageHours: null, overdue: false })).toMatchObject({ id: "backups", status: "warn" });
  });
  it("warns when on but nothing has finished yet", () => {
    expect(backupCheck({ ...base, enabled: true, ageHours: null, overdue: false })).toMatchObject({ status: "warn" });
  });
  it("fails when the last good backup is overdue", () => {
    expect(backupCheck({ ...base, enabled: true, ageHours: 60, overdue: true })).toMatchObject({ status: "fail" });
  });
  it("is ok when recent", () => {
    expect(backupCheck({ ...base, enabled: true, ageHours: 3, overdue: false })).toMatchObject({ status: "ok" });
  });
  it("is part of the report", async () => {
    expect((await instanceStatus()).map((c) => c.id)).toContain("backups");
  });
});
