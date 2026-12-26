import { isIP } from "node:net";
import { z } from "zod";

/** Reads lazily for builds; runtime access validates settings, and TRUST_PROXY matches the limiter's direct env parsing. */
const bool = z
  .string()
  .trim()
  .toLowerCase()
  .refine((v) => v === "0" || v === "1" || v === "true" || v === "false", {
    message: "Expected 0, 1, true or false",
  })
  .default("0")
  .transform((v) => v === "1" || v === "true");

/** An environment line left empty (`NAME=`) counts as not set, which is how compose files disable an option. */
const blankIsUnset = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

/** Trust forwarded addresses only behind a proxy you control; read directly so rate limits work before full config validation. */
export function trustProxyEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = env.TRUST_PROXY?.trim().toLowerCase();
  return v === "1" || v === "true";
}

/** True when both Turnstile keys are set. Read from the environment directly so the proxy can ask on every request. */
export function turnstileConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.TURNSTILE_SITE_KEY?.trim() && env.TURNSTILE_SECRET_KEY?.trim());
}

/** True for localhost, any real 127.x.x.x address and ::1. Anything else is a remote address. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1") return true;
  if (isIP(h) !== 4 || !h.startsWith("127.")) return false;
  return h.split(".").every((part) => {
    const n = Number(part);
    return part.length > 0 && n >= 0 && n <= 255 && String(n) === part;
  });
}

const schema = z
  .object({
    APP_URL: z.string().url().default("http://localhost:3000"),
    /** Master secret for encrypting SSH keys and env vars. 32+ characters. */
    APP_SECRET: z.string().min(32, "APP_SECRET must be at least 32 characters"),
    DATABASE_URL: z.string().default("file:./data/egg.db"),

    /** Optional in-app database backup schedule. Unset means backups run only when requested. */
    BACKUP_SCHEDULE_HOURS: z.preprocess(
      blankIsUnset,
      z.coerce.number().int().min(1).max(168).optional()
    ),
    /** Defaults to a `backups` folder beside a local SQLite database. */
    BACKUP_DIR: z.preprocess(
      blankIsUnset,
      z.string().trim().min(1).refine((value) => !/[\p{Quotation_Mark}`]/u.test(value), {
        message: "BACKUP_DIR cannot contain quote characters",
      }).optional()
    ),
    BACKUP_KEEP: z.preprocess(blankIsUnset, z.coerce.number().int().positive().default(14)),
    /** Optional executable called directly with the finished backup path as its only argument. */
    BACKUP_REMOTE_HOOK: z.preprocess(blankIsUnset, z.string().trim().min(1).optional()),

    /** Optional email webhook; without one, invitations use a one-time link. */
    EMAIL_WEBHOOK_URL: z.string().url().optional(),
    /** Optional HMAC secret for the email webhook receiver. Security events use their own secret below. */
    EMAIL_WEBHOOK_SECRET: z.preprocess(
      blankIsUnset,
      z.string().trim().min(16, "EMAIL_WEBHOOK_SECRET must be at least 16 characters").optional()
    ),
    /** Optional destination for security events; delivery is best effort. */
    SECURITY_EVENT_WEBHOOK_URL: z.string().url().optional(),
    /** Use a separate HMAC secret so an event receiver cannot forge email requests. */
    SECURITY_EVENT_WEBHOOK_SECRET: z.preprocess(
      blankIsUnset,
      z.string().trim().min(16, "SECURITY_EVENT_WEBHOOK_SECRET must be at least 16 characters").optional()
    ),

    HACKCLUB_CLIENT_ID: z.string().optional(),
    HACKCLUB_CLIENT_SECRET: z.string().optional(),

    /** `open`, email-bound `invite_only`, or `closed`; unclaimed instances stay open for the first administrator. */
    SIGNUP_MODE: z.preprocess(blankIsUnset, z.enum(["open", "invite_only", "closed"]).default("open")),
    /** Allow email-and-password accounts (`pw:`). Off unless enabled. */
    PASSWORD_ACCOUNTS: bool,
    /** Allow email-code accounts (`em:`); requires the email webhook or instance SMTP settings. */
    EMAIL_CODE_SIGNIN: bool,
    /** Cloudflare Turnstile site key, public, for the sign-up widget. Set together with the secret key, or neither. */
    TURNSTILE_SITE_KEY: z.preprocess(blankIsUnset, z.string().trim().min(1).optional()),
    /** Cloudflare Turnstile secret key, server only. When both keys are set, account creation and email-code requests need a passing token. */
    TURNSTILE_SECRET_KEY: z.preprocess(blankIsUnset, z.string().trim().min(1).optional()),
    /** Configure an OIDC issuer, client id and secret together; accounts use the `oidc:` prefix. */
    AUTH_OIDC_ISSUER: z.preprocess(blankIsUnset, z.string().trim().url().optional()),
    AUTH_OIDC_CLIENT_ID: z.preprocess(blankIsUnset, z.string().trim().optional()),
    AUTH_OIDC_CLIENT_SECRET: z.preprocess(blankIsUnset, z.string().optional()),
    /** Button text: "Continue with <name>". */
    AUTH_OIDC_NAME: z.preprocess(blankIsUnset, z.string().trim().min(1).max(40).default("your identity provider")),
    AUTH_OIDC_SCOPES: z.preprocess(blankIsUnset, z.string().trim().default("openid profile email")),
    /** Believe the provider's email even when it does not send `email_verified`. */
    AUTH_OIDC_TRUST_EMAIL: bool,
    /** Comma-separated email domains allowed to sign in. Empty means any account at the provider. */
    AUTH_OIDC_ALLOWED_DOMAINS: z.preprocess(blankIsUnset, z.string().optional()),
    /** First-admin claim secret; when unset, one is generated and logged on an unclaimed instance. Minimum 16 characters. */
    SETUP_TOKEN: z.preprocess(blankIsUnset, z.string().trim().min(16, "SETUP_TOKEN must be at least 16 characters").optional()),
    /** Local development only: sign in as a fake user without Hack Club Auth. */
    DEV_LOGIN: bool,
    /** Allow owner sign-in without an external account; remote APP_URL needs LOCAL_MODE_ALLOW_REMOTE. */
    LOCAL_MODE: bool,
    /** Private first-sign-in and password-reset key; created by setup, never the regular password. */
    LOCAL_MODE_SECRET: z.string().min(32, "LOCAL_MODE_SECRET must be at least 32 characters").optional(),
    /** Explicit override that lets LOCAL_MODE run on a non-local APP_URL. Use only behind your own access control. */
    LOCAL_MODE_ALLOW_REMOTE: bool,
    /** Believe X-Forwarded-For and X-Real-IP for client addresses. See trustProxyEnabled. */
    TRUST_PROXY: bool,
    /** Optional bearer token for the self-hosted Prometheus endpoint. Empty means the endpoint is disabled. */
    METRICS_TOKEN: z.preprocess(
      blankIsUnset,
      z.string().trim().min(24, "METRICS_TOKEN must be at least 24 characters").optional()
    ),

    /** Maximum absolute lifetime of a browser sign-in. Existing sessions keep their saved expiry. */
    SESSION_MAX_DAYS: z.preprocess(blankIsUnset, z.coerce.number().int().min(1).max(90).default(30)),
    /** Optional idle timeout for browser sign-ins. Unset means no idle expiry. */
    SESSION_IDLE_HOURS: z.preprocess(blankIsUnset, z.coerce.number().int().min(1).max(2160).optional()),
    /** Optional cap on active browser sign-ins per account. Unset means unlimited. */
    SESSION_MAX_PER_USER: z.preprocess(blankIsUnset, z.coerce.number().int().min(1).max(100).optional()),

    GITHUB_APP_ID: z.string().optional(),
    GITHUB_APP_SLUG: z.string().optional(),
    GITHUB_APP_CLIENT_ID: z.string().optional(),
    GITHUB_APP_CLIENT_SECRET: z.string().optional(),
    /** PEM text. "\n" escape sequences are accepted. */
    GITHUB_APP_PRIVATE_KEY: z.string().optional(),
    GITHUB_WEBHOOK_SECRET: z.string().optional(),

    /** Where a deployment's source is cloned and packed before it is uploaded. Nothing is built here. */
    DEPLOY_WORK_DIR: z.string().default("./data/work"),
    /** Where systemd units are written on the container. Only change for testing. */
    UNIT_DIR: z.string().default("/etc/systemd/system"),
    /** Where Nest's SSH bastion lives. */
    NEST_HOST: z.string().default("hackclub.app"),
    NEST_PORT: z.coerce.number().int().positive().default(22),
  })
  .superRefine((c, ctx) => {
    if (c.LOCAL_MODE && !c.LOCAL_MODE_SECRET) {
      ctx.addIssue({
        code: "custom",
        path: ["LOCAL_MODE_SECRET"],
        message:
          "LOCAL_MODE requires a private LOCAL_MODE_SECRET. Existing installs must add a random secret of at least 32 characters to .env.local; the setup command will not overwrite that file.",
      });
    }
    // Refuse mixed local/Hack Club auth so OAuth routes cannot become reachable on a local install.
    // Empty strings are how an install disables an OAuth app; treat those as absent.
    if (c.LOCAL_MODE && (c.HACKCLUB_CLIENT_ID || c.HACKCLUB_CLIENT_SECRET)) {
      ctx.addIssue({
        code: "custom",
        path: ["LOCAL_MODE"],
        message:
          "LOCAL_MODE cannot be combined with Hack Club credentials. " +
          "Unset HACKCLUB_CLIENT_ID and HACKCLUB_CLIENT_SECRET, or turn LOCAL_MODE off, " +
          "so local sign-in cannot drift into OAuth.",
      });
    }
    if (Boolean(c.TURNSTILE_SITE_KEY) !== Boolean(c.TURNSTILE_SECRET_KEY)) {
      ctx.addIssue({
        code: "custom",
        path: ["TURNSTILE_SECRET_KEY"],
        message: "Set TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY together, or neither.",
      });
    }
    const oidc = [c.AUTH_OIDC_ISSUER, c.AUTH_OIDC_CLIENT_ID, c.AUTH_OIDC_CLIENT_SECRET].filter(Boolean).length;
    if (oidc !== 0 && oidc !== 3) {
      ctx.addIssue({
        code: "custom",
        path: ["AUTH_OIDC_ISSUER"],
        message: "Set AUTH_OIDC_ISSUER, AUTH_OIDC_CLIENT_ID and AUTH_OIDC_CLIENT_SECRET together, or none of them.",
      });
    }
    if (c.LOCAL_MODE && (oidc === 3 || c.PASSWORD_ACCOUNTS)) {
      ctx.addIssue({
        code: "custom",
        path: ["LOCAL_MODE"],
        message:
          "LOCAL_MODE is the one-person setup and cannot be combined with an OpenID Connect provider or PASSWORD_ACCOUNTS. " +
          "Turn LOCAL_MODE off to run an instance with several accounts.",
      });
    }
    if (!c.LOCAL_MODE || c.LOCAL_MODE_ALLOW_REMOTE) return;
    let hostname: string;
    try {
      hostname = new URL(c.APP_URL).hostname;
    } catch {
      // `.url()` already reports invalid APP_URL values.
      return;
    }
    if (isLoopbackHost(hostname)) return;
    ctx.addIssue({
      code: "custom",
      path: ["LOCAL_MODE"],
      message:
        "LOCAL_MODE signs anyone in as the owner, so APP_URL must be localhost or 127.0.0.1. " +
        "Set APP_URL to a local address, or set LOCAL_MODE_ALLOW_REMOTE=1 if you control who can reach the site.",
    });
  });

export type Config = z.infer<typeof schema>;

let cached: Config | undefined;

export function config(): Config {
  if (cached) return cached;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map(
      (i) => `  ${i.path.join(".")}: ${i.message}`
    );
    throw new Error(
      `Invalid environment configuration:\n${lines.join("\n")}\n` +
        "Run `pnpm run setup` to create .env.local, or see .env.example."
    );
  }
  cached = parsed.data;
  if (cached.GITHUB_APP_PRIVATE_KEY) {
    cached.GITHUB_APP_PRIVATE_KEY = cached.GITHUB_APP_PRIVATE_KEY.replace(
      /\\n/g,
      "\n"
    );
  }
  return cached;
}

/** For tests: drop the cached config so a changed process.env is re-read. */
export function resetConfigForTests() {
  cached = undefined;
}

export function localModeEnabled() {
  return config().LOCAL_MODE;
}

export function hackClubConfigured() {
  const settings = config();
  return Boolean(settings.HACKCLUB_CLIENT_ID && settings.HACKCLUB_CLIENT_SECRET);
}

/** True when a generic OpenID Connect provider is fully configured. */
export function oidcConfigured() {
  const settings = config();
  return Boolean(settings.AUTH_OIDC_ISSUER && settings.AUTH_OIDC_CLIENT_ID && settings.AUTH_OIDC_CLIENT_SECRET);
}

/** True when people can make an account with an email and a password. */
export function passwordAccountsEnabled() {
  return config().PASSWORD_ACCOUNTS;
}

/** Reads the sign-in flag; transport availability is checked when a code is sent because SMTP settings are stored in the database. */
export function emailCodeSigninEnabled() {
  return config().EMAIL_CODE_SIGNIN;
}

/** Shared by the login page, password lockout rule, and instance doctor. */
export function signInMethods() {
  return {
    hackClub: hackClubConfigured(),
    oidc: oidcConfigured(),
    passwordAccounts: passwordAccountsEnabled(),
    emailCode: emailCodeSigninEnabled(),
    local: localModeEnabled(),
  };
}

export function githubConfigured() {
  const c = config();
  return Boolean(
    c.GITHUB_APP_ID &&
      c.GITHUB_APP_PRIVATE_KEY &&
      c.GITHUB_APP_CLIENT_ID &&
      c.GITHUB_APP_CLIENT_SECRET &&
      c.GITHUB_WEBHOOK_SECRET
  );
}
