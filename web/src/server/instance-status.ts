import { and, desc, eq, gte, isNotNull, lte, sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import path from "node:path";
import { config, isLoopbackHost, signInMethods, trustProxyEnabled } from "@/server/config";
import { getFlag, instanceUnclaimed } from "@/server/instance-flags";
import { backupStatus } from "@/server/backups";
import { getDb, schema } from "@/server/db";
import { mailConfigured } from "@/server/mail";
import { getSmtpSettings } from "@/server/smtp";

export type InstanceStatusCheck = {
  id: string;
  title: string;
  status: "ok" | "warn" | "fail";
  detail: string;
  fix?: string;
};

const SECRET_MIN_LENGTH = 32;
// Match jobs.ts's lease expiry: leases are renewed every 15 seconds and become stale after 60.
const WORKER_LEASE_WINDOW_MS = 60_000;

function result(
  id: string,
  title: string,
  status: InstanceStatusCheck["status"],
  detail: string,
  fix?: string,
): InstanceStatusCheck {
  return { id, title, status, detail, ...(status === "ok" || !fix ? {} : { fix }) };
}

/** Safe to include in a health report: only length/configuration is reported, never the secret. */
export function appSecretCheck(secret: string | undefined): InstanceStatusCheck {
  if (typeof secret !== "string" || secret.length < SECRET_MIN_LENGTH) {
    return result("app-secret", "Application secret", "fail", "APP_SECRET must be at least 32 characters.", "Set APP_SECRET to a random value of 32 characters or more.");
  }
  return result("app-secret", "Application secret", "ok", "APP_SECRET meets the 32-character minimum.");
}

function signInCheck(): InstanceStatusCheck {
  const methods = signInMethods();
  const configured = ([
    ["hackClub", "Hack Club Auth"],
    ["oidc", "OpenID Connect"],
    ["passwordAccounts", "password accounts"],
    ["emailCode", "email-code sign-in"],
    ["local", "local sign-in"],
  ] as const).filter(([key]) => methods[key]).map(([, label]) => label);
  if (configured.length === 0) {
    return result("sign-in-methods", "Sign-in methods", "fail", "No sign-in method is configured.", "Configure Hack Club Auth, OpenID Connect, password accounts, email-code sign-in, or local sign-in.");
  }
  return result("sign-in-methods", "Sign-in methods", "ok", `Configured: ${configured.join(", ")}.`);
}

async function signupCheck(): Promise<InstanceStatusCheck> {
  const settings = config();
  try {
    if (await instanceUnclaimed()) {
      return result("signup-policy", "Sign-up policy", "warn", "No administrator: this instance is unclaimed.", "Sign in and claim it at /setup.");
    }

    const enabled = await getFlag("signups_enabled") !== "false";
    if (settings.SIGNUP_MODE === "closed" || !enabled) {
      return result("signup-policy", "Sign-up policy", "ok", "Sign-ups are closed.");
    }
    if (settings.SIGNUP_MODE === "invite_only") {
      return result("signup-policy", "Sign-up policy", "ok", "New accounts need an invitation.");
    }
    return result("signup-policy", "Sign-up policy", "warn", "Sign-ups are open to anyone who can reach this instance.", "Set SIGNUP_MODE=closed or invite_only when registration should be restricted.");
  } catch {
    return result("signup-policy", "Sign-up policy", "fail", "Could not verify the sign-up policy.", "Restore database access, then reload the health report.");
  }
}

function appUrlCheck(): InstanceStatusCheck {
  const url = new URL(config().APP_URL);
  if (isLoopbackHost(url.hostname)) {
    return result("app-url-https", "Public URL", "ok", "APP_URL uses a loopback address.");
  }
  if (url.protocol === "https:") {
    return result("app-url-https", "Public URL", "ok", "APP_URL uses HTTPS.");
  }
  return result("app-url-https", "Public URL", "warn", "APP_URL uses HTTP for a public hostname.", "Serve Egg over HTTPS and set APP_URL to the https:// address.");
}

function trustProxyCheck(): InstanceStatusCheck {
  const settings = config();
  const enabled = trustProxyEnabled();
  if (enabled !== settings.TRUST_PROXY) {
    return result("trust-proxy", "Trusted proxy", "fail", "TRUST_PROXY is parsed differently by the request and application configuration.", "Use TRUST_PROXY=1 or TRUST_PROXY=0, then restart Egg.");
  }
  if (enabled) {
    return result("trust-proxy", "Trusted proxy", "ok", "TRUST_PROXY is on; rate limits use the client address from the proxy.");
  }
  return result("trust-proxy", "Trusted proxy", "warn", "TRUST_PROXY is off: sign-in and token guesses are not limited per address.", "Set TRUST_PROXY=1 only if a reverse proxy in front of Egg sets X-Forwarded-For. Otherwise leave it off.");
}

async function workerCheck(now = new Date()): Promise<InstanceStatusCheck> {
  try {
    const db = await getDb();
    const cutoff = new Date(now.getTime() - WORKER_LEASE_WINDOW_MS);
    const lease = await db.select({ lockedAt: schema.jobs.lockedAt })
      .from(schema.jobs)
      .where(and(
        eq(schema.jobs.state, "running"),
        isNotNull(schema.jobs.lockedBy),
        isNotNull(schema.jobs.lockedAt),
        gte(schema.jobs.lockedAt, cutoff),
        lte(schema.jobs.lockedAt, now),
      ))
      .orderBy(desc(schema.jobs.lockedAt))
      .limit(1)
      .get();
    if (lease) {
      return result("worker", "Deployment worker", "ok", "A deployment worker renewed an active job lease recently.");
    }
    const runWorker = process.env.RUN_WORKER === "1";
    const detail = runWorker
      ? "No recent deployment job lease is recorded. Idle workers do not write heartbeats."
      : "No recent deployment job lease is recorded, and RUN_WORKER is off; a separate worker may be running.";
    return result("worker", "Deployment worker", "warn", detail, "Confirm a worker is running with RUN_WORKER=1 or pnpm worker.");
  } catch {
    return result("worker", "Deployment worker", "warn", "Could not check for a recent deployment job lease.", "Restore database access and confirm a worker is running.");
  }
}

async function migrationsCheck(): Promise<InstanceStatusCheck> {
  try {
    const expected = readMigrationFiles({ migrationsFolder: path.join(process.cwd(), "drizzle") });
    const db = await getDb();
    const appliedRows = await db.all<{ created_at: number }>(sql`SELECT created_at FROM __drizzle_migrations`);
    const applied = new Set(appliedRows.map((row) => Number(row.created_at)));
    const missing = expected.filter((migration) => !applied.has(migration.folderMillis));
    if (missing.length === 0) {
      return result("database-migrations", "Database migrations", "ok", `All ${expected.length} database migrations are applied.`);
    }
    return result("database-migrations", "Database migrations", "fail", `${missing.length} database migration${missing.length === 1 ? " is" : "s are"} missing.`, "Restart Egg so it can apply the pending migrations.");
  } catch {
    return result("database-migrations", "Database migrations", "fail", "Could not verify that database migrations are applied.", "Check database access and restart Egg so migrations can complete.");
  }
}

async function mailCheck(): Promise<InstanceStatusCheck> {
  const settings = config();
  const emailCodesRequired = settings.EMAIL_CODE_SIGNIN;
  const invitationsMatter = settings.SIGNUP_MODE === "invite_only";
  if (!emailCodesRequired && !invitationsMatter) {
    return result("mail-transport", "Mail transport", "ok", "Mail is optional for the current sign-in and sign-up settings.");
  }

  let smtpConfigured = false;
  let smtpReadFailed = false;
  let smtpPasswordMissing = false;
  const mailServiceConfigured = mailConfigured();
  if (!mailServiceConfigured) {
    try {
      const settings = await getSmtpSettings();
      smtpPasswordMissing = Boolean(settings?.username && !settings.hasPassword);
      smtpConfigured = settings !== null && !smtpPasswordMissing;
    } catch {
      smtpReadFailed = true;
    }
  }
  const configured = mailServiceConfigured || smtpConfigured;
  if (configured) {
    return result("mail-transport", "Mail transport", "ok", "Email delivery is configured for sign-in codes and invitations.");
  }
  if (emailCodesRequired) {
    return result(
      "mail-transport",
      "Mail transport",
      "fail",
      smtpReadFailed
        ? "Email-code sign-in is on, but mail delivery could not be verified."
        : smtpPasswordMissing
          ? "Email-code sign-in is on, but SMTP authentication has no saved password."
          : "Email-code sign-in is on, but no mail transport is configured.",
      "Configure an email webhook or SMTP settings before enabling email-code sign-in.",
    );
  }
  return result(
    "mail-transport",
    "Mail transport",
    "warn",
    smtpReadFailed
      ? "Invite-only sign-up is on, but mail delivery could not be verified."
      : smtpPasswordMissing
        ? "Invite-only sign-up is on, but SMTP authentication has no saved password; invitation links must be shared manually."
        : "Invite-only sign-up is on without a mail transport; invitation links must be shared manually.",
    "Configure an email webhook or SMTP settings to deliver invitations by email.",
  );
}

function localModeCheck(): InstanceStatusCheck {
  const settings = config();
  if (!settings.LOCAL_MODE) return result("local-mode", "Local mode", "ok", "LOCAL_MODE is off.");
  if (!isLoopbackHost(new URL(settings.APP_URL).hostname)) {
    return result("local-mode", "Local mode", "fail", "LOCAL_MODE is enabled for a remote APP_URL.", "Turn LOCAL_MODE off or use a loopback APP_URL.");
  }
  return result("local-mode", "Local mode", "ok", "LOCAL_MODE is limited to a loopback APP_URL.");
}

function devLoginCheck(): InstanceStatusCheck {
  if (config().DEV_LOGIN && process.env.NODE_ENV === "production") {
    return result("dev-login", "Development login", "fail", "DEV_LOGIN is enabled in production.", "Set DEV_LOGIN=0 in the production environment and restart Egg.");
  }
  if (config().DEV_LOGIN) {
    return result("dev-login", "Development login", "warn", "DEV_LOGIN is enabled for a non-production environment.");
  }
  return result("dev-login", "Development login", "ok", "DEV_LOGIN is off.");
}

/** Read the running configuration and operational state without exposing configured secrets. */
/** Whether automatic backups are on, and whether the last good one is recent enough. */
export function backupCheck(status: { enabled: boolean; intervalHours: number | null; ageHours: number | null; overdue: boolean; lastFailureAt: Date | null; remoteFailed?: boolean }): InstanceStatusCheck {
  if (!status.enabled) {
    return result("backups", "Automatic backups", "warn", "BACKUP_SCHEDULE_HOURS is not set, so the app makes no backups itself.", "Set BACKUP_SCHEDULE_HOURS, or run deploy/backup.sh from cron.");
  }
  if (status.ageHours === null) {
    return result("backups", "Automatic backups", "warn", "Backups are on but none has finished yet.", "Run one under Administration, Backups, and check the log if it fails.");
  }
  if (status.overdue) {
    return result("backups", "Automatic backups", "fail", `The last good backup is ${Math.round(status.ageHours)} hours old; one is due every ${status.intervalHours} hours.`, "Check the backup runs and the server log, and that the worker is running.");
  }
  if (status.remoteFailed) {
    return result("backups", "Automatic backups", "warn", "The newest backup was saved on this server, but copying it off the server failed.", "Open Administration, Backups to see why.");
  }
  return result("backups", "Automatic backups", "ok", `The last good backup is ${Math.round(status.ageHours)} hours old.`);
}

export async function instanceStatus(): Promise<InstanceStatusCheck[]> {
  const settings = config();
  const [signup, worker, migrations, mail, backups] = await Promise.all([
    signupCheck(),
    workerCheck(),
    migrationsCheck(),
    mailCheck(),
    backupStatus().then(backupCheck),
  ]);
  return [
    signInCheck(),
    signup,
    appUrlCheck(),
    trustProxyCheck(),
    appSecretCheck(settings.APP_SECRET),
    worker,
    migrations,
    mail,
    backups,
    localModeCheck(),
    devLoginCheck(),
  ];
}
