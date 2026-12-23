import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetConfigForTests } from "@/server/config";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { createServer } from "@/server/servers";
import { saveSmtpSettings } from "@/server/smtp";
import { useFreshDb } from "@/server/test/db";
import { setupChecklist } from "@/server/setup-checklist";

const ADMIN = "checklist-admin";
const SECRETS = {
  APP_SECRET: "checklist-app-secret-value-for-tests-only",
  HACKCLUB_CLIENT_SECRET: "checklist-hackclub-secret-value",
  GITHUB_APP_PRIVATE_KEY: "checklist-private-key-value",
  GITHUB_WEBHOOK_SECRET: "checklist-webhook-secret-value",
  GITHUB_APP_CLIENT_SECRET: "checklist-client-secret-value",
};

let ctx: Awaited<ReturnType<typeof useFreshDb>>;

beforeAll(async () => {
  ctx = await useFreshDb();
});

afterAll(async () => {
  await ctx.cleanup();
});

/** A production-like instance on a public address with nothing set up beyond what each test adds. */
function env(overrides: Record<string, string> = {}) {
  const values: Record<string, string> = {
    APP_SECRET: SECRETS.APP_SECRET,
    APP_URL: "https://egg.example.test",
    SIGNUP_MODE: "open",
    PASSWORD_ACCOUNTS: "0",
    EMAIL_CODE_SIGNIN: "0",
    EMAIL_WEBHOOK_URL: "",
    HACKCLUB_CLIENT_ID: "",
    HACKCLUB_CLIENT_SECRET: "",
    AUTH_OIDC_ISSUER: "",
    AUTH_OIDC_CLIENT_ID: "",
    AUTH_OIDC_CLIENT_SECRET: "",
    LOCAL_MODE: "0",
    DEV_LOGIN: "0",
    BACKUP_SCHEDULE_HOURS: "",
    GITHUB_APP_ID: "",
    GITHUB_APP_SLUG: "",
    GITHUB_APP_CLIENT_ID: "",
    GITHUB_APP_CLIENT_SECRET: "",
    GITHUB_APP_PRIVATE_KEY: "",
    GITHUB_WEBHOOK_SECRET: "",
    SECURITY_REPORT_ADMIN_ID: ADMIN,
    ...overrides,
  };
  for (const [key, value] of Object.entries(values)) vi.stubEnv(key, value);
  // The schema rejects an empty webhook URL, so "not set" has to mean absent.
  if (!values.EMAIL_WEBHOOK_URL) delete process.env.EMAIL_WEBHOOK_URL;
  resetConfigForTests();
}

beforeEach(async () => {
  env();
  await ctx.db.delete(schema.servers);
  await ctx.db.delete(schema.smtpSettings);
  await ctx.db.delete(schema.backupRuns);
  await ctx.db.delete(schema.instanceFlags);
  await ctx.db.delete(schema.users);
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

const list = async () => new Map((await setupChecklist(ADMIN)).map((item) => [item.id, item]));

describe("set-up checklist", () => {
  it("refuses anyone who is not an instance administrator", async () => {
    await expect(setupChecklist("somebody-else")).rejects.toMatchObject({ status: 403 });
  });

  it("marks a fresh public instance as not set up", async () => {
    const items = await list();
    expect([...items.keys()]).toEqual(["sign-in", "https", "server", "github-app", "email", "backups"]);
    expect(items.get("sign-in")).toMatchObject({ done: false });
    expect(items.get("https")).toMatchObject({ done: true });
    expect(items.get("server")).toMatchObject({ done: false });
    expect(items.get("github-app")).toMatchObject({ done: false, optional: true });
    expect(items.get("email")).toMatchObject({ done: false, optional: true });
    expect(items.get("backups")).toMatchObject({ done: false });
  });

  it("asks who can sign up once a method can create accounts", async () => {
    env({ PASSWORD_ACCOUNTS: "1" });
    expect((await list()).get("signups")).toMatchObject({ done: false });

    env({ PASSWORD_ACCOUNTS: "1", SIGNUP_MODE: "invite_only" });
    expect((await list()).get("signups")).toMatchObject({ done: true });

    env({ PASSWORD_ACCOUNTS: "1" });
    await ctx.db.insert(schema.instanceFlags).values({ key: "signups_enabled", value: "false", updatedAt: new Date() });
    expect((await list()).get("signups")).toMatchObject({ done: true, detail: "New sign-ups are closed." });
  });

  it("does not count email codes as a way in until mail can be sent", async () => {
    env({ EMAIL_CODE_SIGNIN: "1" });
    let items = await list();
    expect(items.get("sign-in")).toMatchObject({ done: false });
    expect(items.get("email")).toMatchObject({ done: false, optional: false });

    await saveSmtpSettings({ host: "mail.example.test", port: 465, username: "egg", fromAddress: "egg@example.test", secure: true });
    expect((await list()).get("email")).toMatchObject({ done: false, detail: "SMTP has a username but no saved password." });
    expect((await list()).get("sign-in")).toMatchObject({ done: false });

    await saveSmtpSettings({ host: "mail.example.test", port: 465, username: "egg", password: "checklist-smtp-password", fromAddress: "egg@example.test", secure: true });
    items = await list();
    expect(items.get("email")).toMatchObject({ done: true });
    expect(items.get("sign-in")).toMatchObject({ done: true });
    expect(JSON.stringify([...items.values()])).not.toContain("checklist-smtp-password");
  });

  it("counts a server only after its connection test has passed", async () => {
    const user = await upsertUser({ id: "checklist-owner", name: "Owner", email: null, slackId: null });
    await createServer(user.id, "checklist-server");
    expect((await list()).get("server")).toMatchObject({ done: false });

    await ctx.db.update(schema.servers).set({ status: "connected" });
    expect((await list()).get("server")).toMatchObject({ done: true });
  });

  it("follows the backup schedule and its last good run", async () => {
    env({ BACKUP_SCHEDULE_HOURS: "24" });
    expect((await list()).get("backups")).toMatchObject({ done: false });

    const now = new Date();
    await ctx.db.insert(schema.backupRuns).values({ id: "run", startedAt: now, finishedAt: now, ok: true, remoteOk: true, bytes: 1 });
    expect((await list()).get("backups")).toMatchObject({ done: true });
  });

  it("leaves out HTTPS for a loopback address and warns about plain HTTP elsewhere", async () => {
    env({ APP_URL: "http://localhost:3000" });
    expect((await list()).has("https")).toBe(false);

    env({ APP_URL: "http://egg.example.test" });
    expect((await list()).get("https")).toMatchObject({ done: false });
  });

  it("marks the GitHub App done without returning any configured secret", async () => {
    env({
      HACKCLUB_CLIENT_ID: "client",
      HACKCLUB_CLIENT_SECRET: SECRETS.HACKCLUB_CLIENT_SECRET,
      GITHUB_APP_ID: "1",
      GITHUB_APP_SLUG: "egg-test",
      GITHUB_APP_CLIENT_ID: "client",
      GITHUB_APP_CLIENT_SECRET: SECRETS.GITHUB_APP_CLIENT_SECRET,
      GITHUB_APP_PRIVATE_KEY: SECRETS.GITHUB_APP_PRIVATE_KEY,
      GITHUB_WEBHOOK_SECRET: SECRETS.GITHUB_WEBHOOK_SECRET,
    });
    const items = await list();
    expect(items.get("github-app")).toMatchObject({ done: true });
    const sent = JSON.stringify([...items.values()]);
    for (const secret of Object.values(SECRETS)) expect(sent).not.toContain(secret);
  });
});
