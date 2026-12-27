import { spawnSync } from "node:child_process";
import { rm } from "node:fs/promises";
import path from "node:path";
import { eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_PASSWORD_MAX_BYTES, LOCAL_PASSWORD_MIN_CHARS, hashLocalPassword, verifyLocalPassword } from "@/server/auth/local-password";
import { createSession, upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { newId, sha256Hex } from "@/server/crypto";
import { redeemLoginLink } from "@/server/login-links";
import { useFreshDb } from "@/server/test/db";
import { plantGrant } from "@/server/test/oauth-grant";
import { createApiToken, principalFor } from "@/server/api-tokens";
import { principalForOAuthToken } from "@/server/oauth";

const SCRIPT = path.resolve("scripts/egg-admin.mjs");
const SECRET_PASSWORD = "p".repeat(LOCAL_PASSWORD_MIN_CHARS);

describe("egg-admin", { timeout: 180_000 }, () => {
  let db: Awaited<ReturnType<typeof useFreshDb>>["db"];
  let cleanup: (() => Promise<void>) | undefined;
  let dbFile = "";
  let dbDir = "";
  let sequence = 0;

  beforeAll(async () => {
    const fresh = await useFreshDb();
    db = fresh.db;
    cleanup = fresh.cleanup;
    dbFile = process.env.DATABASE_URL!.slice("file:".length);
    dbDir = path.dirname(dbFile);
  });

  afterAll(async () => {
    await cleanup?.();
    // libSQL can hold a temp database open briefly after close() on Windows.
    if (dbDir) await rm(dbDir, { recursive: true, force: true, maxRetries: 100, retryDelay: 100 }).catch(() => {});
  });

  async function user({
    signInId = `hc:test-${++sequence}`,
    name = `Test User ${sequence}`,
    email = `admin-${sequence}@example.test`,
  }: { signInId?: string; name?: string; email?: string | null } = {}) {
    return upsertUser({ id: signInId, name, email, slackId: null });
  }

  async function credential(userId: string | null, password = "original-password-2026") {
    const now = new Date();
    await db.insert(schema.localAuthCredentials).values({
      id: newId(),
      userId,
      passwordHash: await hashLocalPassword(password),
      recoveryKeyHash: null,
      createdAt: now,
      updatedAt: now,
    });
  }

  function run(args: string[], env: Record<string, string | undefined> = {}, withDbFlag = true) {
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      EGG_NEW_PASSWORD: undefined,
      SECURITY_REPORT_ADMIN_ID: undefined,
      ...env,
    };
    for (const [key, value] of Object.entries(childEnv)) if (value === undefined) delete childEnv[key];
    const result = spawnSync(process.execPath, [SCRIPT, ...(withDbFlag ? ["--db", dbFile] : []), ...args], {
      encoding: "utf8",
      env: childEnv,
      timeout: 120_000,
    });
    return { status: result.status, out: `${result.stdout}${result.stderr}` };
  }

  it("lists users and administrators without exposing credential fields", async () => {
    const owner = await user({ signInId: "pw:list-test", name: "List Test", email: "list@example.test" });
    await credential(owner.id);
    await db.insert(schema.instanceAdmins).values({ userId: owner.id, grantedBy: null, grantedAt: new Date() });

    const users = run(["list-users"], {}, false);
    expect(users.status, users.out).toBe(0);
    expect(users.out).toContain("id\tname\temail\tsign-in\tadmin\tbanned");
    expect(users.out).toContain(`${owner.id}\tList Test\tlist@example.test\tpw\tyes\tno`);
    expect(users.out).not.toContain("scrypt$");
    expect(users.out).not.toContain("original-password-2026");

    const admins = run(["list-admins"]);
    expect(admins.status, admins.out).toBe(0);
    expect(admins.out).toContain(`${owner.id}\tList Test\tlist@example.test\tpw\tyes\tno`);
  });

  it("accepts the leading -- that pnpm run passes through", async () => {
    const result = run(["--", "--db", dbFile, "list-users"], {}, false);
    expect(result.status, result.out).toBe(0);
  });

  it("grants administration by email and records a host audit row", async () => {
    const target = await user({ signInId: "hc:grant-target", email: "grant@example.test" });

    const result = run(["grant-admin", "GRANT@example.test"]);
    expect(result.status, result.out).toBe(0);
    expect((await db.select().from(schema.instanceAdmins).all()).map((row) => row.userId)).toContain(target.id);
    const rows = await db.select().from(schema.auditLog).all();
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ userId: "host-cli", action: "host.grant_admin", target: target.id, level: "instance" }),
    ]));
  });

  it("refuses to revoke the last administrator unless --force is given", async () => {
    await db.delete(schema.instanceAdmins);
    const admin = await user({ signInId: "hc:last-admin", email: "last@example.test" });
    await db.insert(schema.instanceAdmins).values({ userId: admin.id, grantedBy: null, grantedAt: new Date() });

    const refused = run(["revoke-admin", admin.id]);
    expect(refused.status, refused.out).toBe(1);
    expect(refused.out).toMatch(/last administrator/i);
    expect((await db.select().from(schema.instanceAdmins).all()).map((row) => row.userId)).toContain(admin.id);

    const forced = run(["revoke-admin", admin.id, "--force"]);
    expect(forced.status, forced.out).toBe(0);
    expect((await db.select().from(schema.instanceAdmins).all()).map((row) => row.userId)).not.toContain(admin.id);
  });

  it("refuses to revoke the configured security administrator", async () => {
    const admin = await user({ signInId: "hc:configured-admin", email: "security@example.test" });
    await db.insert(schema.instanceAdmins).values({ userId: admin.id, grantedBy: null, grantedAt: new Date() });

    const result = run(["revoke-admin", admin.id], { SECURITY_REPORT_ADMIN_ID: admin.id });
    expect(result.status, result.out).toBe(1);
    expect(result.out).toContain("SECURITY_REPORT_ADMIN_ID");
    expect((await db.select().from(schema.instanceAdmins).all()).map((row) => row.userId)).toContain(admin.id);
  });

  it("sets a password with the app hash and revokes sessions without echoing it", async () => {
    const account = await user({ signInId: "pw:password-target", email: "password@example.test" });
    await credential(account.id);
    await createSession(account.id);
    await db.insert(schema.passkeys).values({ id: "planted", userId: account.id, credentialId: "planted", publicKey: "key", name: "Planted", createdAt: new Date() });

    const result = run(["set-password", account.email!], { EGG_NEW_PASSWORD: SECRET_PASSWORD });
    expect(result.status, result.out).toBe(0);
    expect(result.out).not.toContain(SECRET_PASSWORD);
    const stored = await db.select().from(schema.localAuthCredentials).where(eq(schema.localAuthCredentials.userId, account.id)).get();
    expect(stored).toBeDefined();
    expect(await verifyLocalPassword(SECRET_PASSWORD, stored!.passwordHash)).toBe(true);
    expect(await verifyLocalPassword("original-password-2026", stored!.passwordHash)).toBe(false);
    expect(await db.select().from(schema.sessions).all()).toHaveLength(0);
    expect(await db.select().from(schema.passkeys).all()).toEqual([]);
    const auditRows = await db.select().from(schema.auditLog).all();
    expect(auditRows).toEqual(expect.arrayContaining([
      expect.objectContaining({ userId: "host-cli", action: "host.set_password", target: account.id }),
    ]));
  });

  it("ends API tokens and app grants when it sets a password", async () => {
    const account = await user({ signInId: "pw:api-access", email: "api-access@example.test" });
    const token = await createApiToken(account.id, { name: "Planted", scopes: ["env:write"] });
    const grant = await plantGrant(account.id);

    const result = run(["set-password", account.id], { EGG_NEW_PASSWORD: SECRET_PASSWORD });
    expect(result.status, result.out).toBe(0);
    expect(await principalFor(token.secret)).toBeNull();
    expect(await principalForOAuthToken(grant.access_token)).toBeNull();
    await expect(grant.refresh()).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("updates the null-user local owner credential and enforces the app's password limits", async () => {
    const owner = await user({ signInId: "local:owner", name: "Owner", email: null });
    await credential(null);
    await createSession(owner.id);

    const short = "p".repeat(LOCAL_PASSWORD_MIN_CHARS - 1);
    const refused = run(["set-password", owner.id], { EGG_NEW_PASSWORD: short });
    expect(refused.status, refused.out).toBe(1);
    expect(refused.out).not.toContain(short);
    const original = await db.select().from(schema.localAuthCredentials).where(isNull(schema.localAuthCredentials.userId)).get();
    expect(await verifyLocalPassword("original-password-2026", original!.passwordHash)).toBe(true);

    const tooLong = "x".repeat(LOCAL_PASSWORD_MAX_BYTES + 1);
    const overLimit = run(["set-password", owner.id], { EGG_NEW_PASSWORD: tooLong });
    expect(overLimit.status, overLimit.out).toBe(1);
    expect(overLimit.out).not.toContain(tooLong);

    const nextPassword = "x".repeat(LOCAL_PASSWORD_MAX_BYTES);
    const result = run(["set-password", owner.id], { EGG_NEW_PASSWORD: nextPassword });
    expect(result.status, result.out).toBe(0);
    const updated = await db.select().from(schema.localAuthCredentials).where(isNull(schema.localAuthCredentials.userId)).get();
    expect(updated?.userId).toBeNull();
    expect(await verifyLocalPassword(nextPassword, updated!.passwordHash)).toBe(true);
    expect(await db.select().from(schema.sessions).all()).toHaveLength(0);
  });

  it("revokes sessions by user id and audits the command", async () => {
    const account = await user({ signInId: "hc:session-target", email: "sessions@example.test" });
    await createSession(account.id);

    const result = run(["revoke-sessions", account.id]);
    expect(result.status, result.out).toBe(0);
    expect(await db.select().from(schema.sessions).all()).toHaveLength(0);
    const rows = await db.select().from(schema.auditLog).all();
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ userId: "host-cli", action: "host.revoke_sessions", target: account.id }),
    ]));
  });

  it("mints a login link the app can redeem and audits it as the host operator", async () => {
    const account = await user({ signInId: "hc:host-login-link", email: "host-login-link@example.test" });

    const result = run(["login-link", account.email!, "--minutes", "10"], { APP_URL: "https://egg.example.test" });
    expect(result.status, result.out).toBe(0);
    const url = new URL(result.out.trim().split(/\r?\n/).at(-1)!);
    const token = url.searchParams.get("token")!;
    expect(url.origin).toBe("https://egg.example.test");
    expect(url.pathname).toBe("/login/link");
    expect(await redeemLoginLink(token)).toBe(account.id);

    const loginLink = await db.select().from(schema.loginLinks).where(eq(schema.loginLinks.userId, account.id)).get();
    expect(loginLink?.createdBy).toBe("host-cli");
    expect(loginLink?.tokenHash).toBe(sha256Hex(token));
    expect((await db.select().from(schema.auditLog)).map((row) => row.action)).toContain("host.login_link");
  });

  it("returns usage exit code 2 for invalid commands and arguments", () => {
    const noCommand = run([]);
    expect(noCommand.status, noCommand.out).toBe(2);
    const unknown = run(["destroy-everything"]);
    expect(unknown.status, unknown.out).toBe(2);
    const missingTarget = run(["grant-admin"]);
    expect(missingTarget.status, missingTarget.out).toBe(2);
  });
});
