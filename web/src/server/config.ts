import { isIP } from "node:net";
import { z } from "zod";

/**
 * Environment configuration. Read lazily so `next build` works without
 * secrets; the first request (or the worker start) validates everything.
 * Normalize case and whitespace here so every boolean uses one parser: the
 * rate-limit path reads TRUST_PROXY straight from the environment with the
 * same trimming, and a value like "TRUE" must not be accepted there and
 * rejected here (which used to 500 every request on startup).
 */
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

/**
 * Whether to believe the proxy headers (X-Forwarded-For, X-Real-IP) for client addresses.
 * Off unless TRUST_PROXY is 1 or true. Turn it on only when every request reaches Egg
 * through a reverse proxy you run, which sets those headers itself. Read straight from the
 * environment so a rate limit never depends on the rest of the configuration being valid.
 */
export function trustProxyEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = env.TRUST_PROXY?.trim().toLowerCase();
  return v === "1" || v === "true";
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

    /**
     * Optional email delivery: Egg POSTs {to, subject, text} as JSON here. Unset
     * means no email; invitations then show a one-time link instead.
     */
    EMAIL_WEBHOOK_URL: z.string().url().optional(),
    /** Optional HMAC secret for the email webhook receiver. Security events use their own secret below. */
    EMAIL_WEBHOOK_SECRET: z.preprocess(
      blankIsUnset,
      z.string().trim().min(16, "EMAIL_WEBHOOK_SECRET must be at least 16 characters").optional()
    ),
    /** Optional destination for security events; delivery is best effort. */
    SECURITY_EVENT_WEBHOOK_URL: z.string().url().optional(),
    /** Optional HMAC secret for the security event receiver. It must differ from EMAIL_WEBHOOK_SECRET: the receiver of events (often a third party) learns it, and must not be able to forge mail requests. */
    SECURITY_EVENT_WEBHOOK_SECRET: z.preprocess(
      blankIsUnset,
      z.string().trim().min(16, "SECURITY_EVENT_WEBHOOK_SECRET must be at least 16 characters").optional()
    ),

    HACKCLUB_CLIENT_ID: z.string().optional(),
    HACKCLUB_CLIENT_SECRET: z.string().optional(),

    /**
     * Who may create a new account. `open` allows anyone to sign up (the admin switch
     * `signups_enabled` can still close it). `invite_only` requires an email-bound invite;
     * `closed` refuses every new account. Existing people keep signing in, and an unclaimed
     * instance stays open so its owner can create the first administrator.
     */
    SIGNUP_MODE: z.preprocess(blankIsUnset, z.enum(["open", "invite_only", "closed"]).default("open")),
    /**
     * Let people make an account with an email address and a password, with no outside
     * identity provider. Off unless set. Accounts made this way use the `pw:` id prefix.
     */
    PASSWORD_ACCOUNTS: bool,
    /**
     * Let people sign in with a six-digit code sent to their email address, with no outside
     * identity provider. Off unless set. It works only with a mail transport: EMAIL_WEBHOOK_URL
     * or the instance SMTP settings. Accounts made this way use the `em:` id prefix.
     */
    EMAIL_CODE_SIGNIN: bool,
    /**
     * Any OpenID Connect provider (Keycloak, Authentik, Google, Dex, Zitadel, Okta, ...).
     * Set the issuer, client id and client secret together; Egg finds the endpoints from
     * `<issuer>/.well-known/openid-configuration`. Accounts use the `oidc:` id prefix.
     */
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
    /**
     * Lets the first person claim an empty instance as its administrator. If unset, Egg makes
     * one when it starts with no administrator and prints it to the server log. 16+ characters.
     */
    SETUP_TOKEN: z.preprocess(blankIsUnset, z.string().trim().min(16, "SETUP_TOKEN must be at least 16 characters").optional()),
    /** Local development only: sign in as a fake user without Hack Club Auth. */
    DEV_LOGIN: bool,
    /**
     * Self-hosting on your own computer: sign in without any external account.
     * Off unless set. Refused when APP_URL is not a local address, because anyone
     * who can reach the site could then sign in as the owner.
     */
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
    // LOCAL_MODE signs people in without an external account. If Hack Club credentials
    // are also present, the OAuth login and reauth routes become reachable again, so a
    // self-hosted install could silently drift into Hack Club sign-in. Refuse the mix.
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
      // The .url() check on APP_URL already reports the invalid value; don't
      // throw a raw TypeError out of the refinement and hide that message.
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
  const c = config();
  return Boolean(c.HACKCLUB_CLIENT_ID && c.HACKCLUB_CLIENT_SECRET);
}

/** True when a generic OpenID Connect provider is fully configured. */
export function oidcConfigured() {
  const c = config();
  return Boolean(c.AUTH_OIDC_ISSUER && c.AUTH_OIDC_CLIENT_ID && c.AUTH_OIDC_CLIENT_SECRET);
}

/** True when people can make an account with an email and a password. */
export function passwordAccountsEnabled() {
  return config().PASSWORD_ACCOUNTS;
}

/**
 * True when sign-in by an emailed code is switched on. This only reads the flag. Whether a mail
 * transport exists is checked where a code is sent (emailCodeAvailable in auth/email-code.ts),
 * because SMTP settings live in the database.
 */
export function emailCodeSigninEnabled() {
  return config().EMAIL_CODE_SIGNIN;
}

/**
 * Every way someone can sign in on this instance. Used by the login page, the sign-in lockout
 * rule and the doctor, so they cannot disagree about what is available.
 */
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
