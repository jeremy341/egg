// The checks behind `pnpm run doctor`. Every check is a pure function: it takes what it needs
// as arguments and returns a result, so the unit tests need no real machine state. The few
// functions that do touch the machine (a TCP listen, a temp file) are marked as probes and take
// their dependencies as arguments too.
//
// A result is { ok, name, message, fix, severity }. `severity` says what a failure means:
// "blocker" stops `egg start`, "warning" is shown but does not stop anything. `fix` is one line
// and is empty when the check passed.

import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describeTarget, readS3Config } from "./s3-lib.mjs";

/** What the app needs when package.json has no `engines.node`. */
export const DEFAULT_NODE_RANGE = ">=22.13.0";
export const DEFAULT_APP_URL = "http://localhost:3000";
export const DEFAULT_DATABASE_URL = "file:./data/egg.db";
/** The port `next start` uses when APP_URL does not name one. */
export const DEFAULT_PORT = 3000;
export const MIN_SECRET_LENGTH = 32;
export const MIN_SETUP_TOKEN_LENGTH = 16;

const result = (name, ok, severity, message, fix = "") => ({ ok, name, message, fix: ok ? "" : fix, severity });

// ------------------------------------------------------------- parsing helpers

/** Read the KEY=value lines of a .env file. Handles quotes, comments and `export`. */
export function parseEnvFile(text) {
  const env = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2];
    const quote = value[0];
    if (quote === '"' || quote === "'" || quote === "`") {
      const end = value.indexOf(quote, 1);
      value = end === -1 ? value.slice(1) : value.slice(1, end);
    } else {
      // As Next reads it: in an unquoted value, a # starts a comment with or without a space.
      value = value.split("#")[0].trim();
    }
    env[match[1]] = value;
  }
  return env;
}

const isLoopbackHost = (hostname) => {
  const host = hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
};

/**
 * Where the server listens, from APP_URL. An explicit port wins. With no port the URL points at
 * a proxy (https://egg.example.com), so the app itself listens on Next's default, 3000.
 * A loopback address binds to 127.0.0.1 only, so a copy meant for one computer is not open
 * to the whole network. Returns { ok: true, port, host, url } or { ok: false, message }.
 */
export function resolveServer(appUrl) {
  const text = String(appUrl ?? "").trim() || DEFAULT_APP_URL;
  let url;
  try {
    url = new URL(text);
  } catch {
    // The value is not echoed: a secret pasted onto the wrong line must not end up in the output.
    return { ok: false, message: "APP_URL is not a web address" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, message: "APP_URL must start with http:// or https://" };
  }
  const loopback = isLoopbackHost(url.hostname);
  const explicit = url.port !== "";
  const port = explicit ? Number(url.port) : DEFAULT_PORT;
  if (loopback && !explicit) url.port = String(port);
  const host = loopback ? (url.hostname === "[::1]" ? "::1" : "127.0.0.1") : null;
  return { ok: true, port, host, url: url.origin };
}

/** The port from APP_URL, or null when APP_URL is not a web address. */
export function portFromAppUrl(appUrl) {
  const server = resolveServer(appUrl);
  return server.ok ? server.port : null;
}

/** Extra arguments for `next start` / `next dev` that match APP_URL. */
export function serverArgs(server) {
  return ["-p", String(server.port), ...(server.host ? ["-H", server.host] : [])];
}

/**
 * The database file, or null when DATABASE_URL is not a file: URL (or is in memory). A relative
 * path is relative to `cwd`, which is the web folder: the database layer resolves it the same way.
 */
export function databaseFileFromUrl(databaseUrl, cwd) {
  const url = String(databaseUrl ?? "").trim() || DEFAULT_DATABASE_URL;
  if (!url.startsWith("file:") || url.startsWith("file::memory:")) return null;
  let file;
  if (url.startsWith("file://")) {
    try {
      file = fileURLToPath(url);
    } catch {
      file = url.slice("file:".length);
    }
  } else {
    file = url.slice("file:".length).split("?")[0];
  }
  return path.resolve(cwd, file);
}

/** The folder that holds the database file, or null. */
export function dataDirFromDatabaseUrl(databaseUrl, cwd) {
  const file = databaseFileFromUrl(databaseUrl, cwd);
  return file === null ? null : path.dirname(file);
}

// --------------------------------------------------------------- node version

const parseVersion = (text) => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(text));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
};

const compare = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
};

const COMPARATOR = /(>=|<=|>|<|=|\^|~)?\s*v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?/g;

/** One comparator as a list of [lower, upper) bounds, either of which may be null. */
function bounds(op, major, minorText, patchText) {
  const wild = (t) => t === undefined || t === "x" || t === "*";
  const minorWild = wild(minorText);
  const patchWild = minorWild || wild(patchText);
  const minor = minorWild ? 0 : Number(minorText);
  const patch = patchWild ? 0 : Number(patchText);
  const low = [major, minor, patch];
  const partialUpper = minorWild ? [major + 1, 0, 0] : [major, minor + 1, 0];
  if (op === "" || op === "=") return [low, patchWild ? partialUpper : [major, minor, patch + 1]];
  if (op === "^") {
    if (major > 0 || minorWild) return [low, [major + 1, 0, 0]];
    return [low, minor > 0 || patchWild ? [0, minor + 1, 0] : [0, 0, patch + 1]];
  }
  if (op === "~") return [low, partialUpper];
  if (op === ">=") return [low, null];
  if (op === ">") return patchWild ? [partialUpper, null] : [[major, minor, patch + 1], null];
  if (op === "<=") return [null, patchWild ? partialUpper : [major, minor, patch + 1]];
  return [null, low]; // "<"
}

/**
 * Does `version` satisfy `range`? Understands the forms an `engines` field normally uses
 * (>=, >, <=, <, =, ^, ~, x-ranges, spaces for "and", || for "or"). Returns true or false, or
 * null when the range uses something this small parser does not know.
 */
export function satisfiesRange(version, range) {
  const v = parseVersion(version);
  if (!v) return null;
  for (const alternative of String(range).split("||")) {
    const matches = [...alternative.matchAll(COMPARATOR)];
    const leftover = alternative.replace(COMPARATOR, "").trim();
    if (matches.length === 0 || leftover !== "") return null;
    const allMet = matches.every(([, op = "", major, minor, patch]) => {
      const [low, high] = bounds(op, Number(major), minor, patch);
      return (low === null || compare(v, low) >= 0) && (high === null || compare(v, high) < 0);
    });
    if (allMet) return true;
  }
  return false;
}

/** `version` is process.versions.node. `range` is engines.node from package.json, if any. */
export function checkNode({ version, range }) {
  const name = "Node.js";
  let wanted = typeof range === "string" && range.trim() ? range.trim() : DEFAULT_NODE_RANGE;
  let verdict = satisfiesRange(version, wanted);
  if (verdict === null && wanted !== DEFAULT_NODE_RANGE) {
    wanted = DEFAULT_NODE_RANGE;
    verdict = satisfiesRange(version, wanted);
  }
  if (verdict === null) return result(name, false, "blocker", `Could not read the Node version "${version}"`, "Install Node.js from https://nodejs.org");
  if (verdict) return result(name, true, "blocker", `${version} (needs ${wanted})`);
  return result(name, false, "blocker", `${version} is too old (needs ${wanted})`, "Install a newer Node.js from https://nodejs.org, then run this again.");
}

// ----------------------------------------------------------------------- pnpm

/** `version` is the output of `pnpm --version`, or null when pnpm could not be run. */
export function checkPnpm({ version }) {
  const name = "pnpm";
  const text = typeof version === "string" ? version.trim() : "";
  if (text) return result(name, true, "warning", `${text}`);
  return result(name, false, "warning", "pnpm was not found on the PATH", "Run `corepack enable` (comes with Node), or install it from https://pnpm.io/installation");
}

// ------------------------------------------------------------------------ git

/** `version` is the output of `git --version`, or null when git could not be run. */
export function checkGit({ version }) {
  const name = "Git";
  const text = typeof version === "string" ? version.trim().replace(/^git version /, "") : "";
  if (text) return result(name, true, "warning", text);
  return result(name, false, "warning", "git was not found on the PATH, so Egg cannot fetch your code to deploy it", "Install Git from https://git-scm.com/downloads, then open a new terminal.");
}

// ------------------------------------------------------------- .env.local file

/** `exists`: is .env.local there. `env`: the merged settings (file plus real environment). */
export function checkEnvFile({ exists, env }) {
  const name = "Settings file";
  if (!exists) {
    return result(name, false, "blocker", ".env.local is missing", "Run `pnpm run setup` to create it with a new APP_SECRET.");
  }
  const secret = String(env?.APP_SECRET ?? "").trim();
  if (!secret) {
    return result(name, false, "blocker", "APP_SECRET is not set in .env.local", "Add a line APP_SECRET=<32 or more random characters>, or delete .env.local and run `pnpm run setup`.");
  }
  if (secret.length < MIN_SECRET_LENGTH) {
    return result(name, false, "blocker", `APP_SECRET is ${secret.length} characters (needs at least ${MIN_SECRET_LENGTH})`, "Use a longer APP_SECRET. Changing it makes saved SSH keys and variables unreadable, so back up the old one first.");
  }
  return result(name, true, "blocker", ".env.local found, APP_SECRET is set");
}

/** Words people leave in a secret they meant to replace. A random key does not contain them. */
const PLACEHOLDER_SECRET = /change[-_ ]?(me|this)|replace[-_ ]?(me|this|with)|your[-_ ]?(app[-_ ]?)?secret|secret[-_ ]?(key[-_ ]?)?here|placeholder|example|<[^>]*>|1234567890|abcdefgh/i;
/** 32 random hex characters almost never use fewer than this many different ones. */
const MIN_DISTINCT_CHARACTERS = 8;
const RANDOM_SECRET_COMMAND = `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`;

const looksGuessable = (secret) => PLACEHOLDER_SECRET.test(secret) || new Set(secret).size < MIN_DISTINCT_CHARACTERS;

/**
 * A secret can be long enough and still be guessable. Short or missing values are reported by the
 * Settings file and Sign-in checks. A warning, because replacing APP_SECRET loses saved data.
 */
export function checkSecretStrength({ env }) {
  const name = "Secret strength";
  const keys = ["APP_SECRET", ...(isOn(env, "LOCAL_MODE") ? ["LOCAL_MODE_SECRET"] : [])];
  const present = keys.filter((key) => String(env?.[key] ?? "").trim().length >= MIN_SECRET_LENGTH);
  const weak = present.filter((key) => looksGuessable(String(env[key]).trim()));
  if (weak.length === 0) {
    return result(name, true, "warning", present.length ? `No placeholder or repeated pattern in ${present.join(" and ")}` : "Nothing to check yet");
  }
  const backUp = weak.includes("APP_SECRET") ? " Back up first: changing APP_SECRET makes saved SSH keys and variables unreadable." : "";
  return result(
    name,
    false,
    "warning",
    `${weak.join(" and ")} looks like a placeholder or a repeated pattern, so it could be guessed`,
    `Replace it with the output of: ${RANDOM_SECRET_COMMAND}${backUp}`,
  );
}

/** Session settings are optional, but a value that is set must stay within the app's config range. */
export function checkSessionPolicy({ env = {} }) {
  return [
    { name: "SESSION_MAX_DAYS", min: 1, max: 90, unset: "uses the 30 day default" },
    { name: "SESSION_IDLE_HOURS", min: 1, max: 2160, unset: "has no idle timeout" },
    { name: "SESSION_MAX_PER_USER", min: 1, max: 100, unset: "allows unlimited sessions" },
  ].map(({ name, min, max, unset }) => {
    const raw = env?.[name];
    const value = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
    if (!value) return result(name, true, "blocker", `Unset; ${unset}`);
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed >= min && parsed <= max) {
      return result(name, true, "blocker", `${parsed} is within ${min} to ${max}`);
    }
    return result(
      name,
      false,
      "blocker",
      `${name} must be an integer from ${min} to ${max}`,
      `Set ${name} to an integer from ${min} to ${max}, or leave it blank.`,
    );
  });
}

// ----------------------------------------------------------------------- port

/**
 * `server` comes from resolveServer. `free` is true, or false, or an error code string such as
 * "EADDRINUSE" or "EACCES" from the listen attempt.
 */
export function checkPort({ server, free }) {
  const name = "Port";
  if (!server.ok) return result(name, false, "blocker", server.message, "Set APP_URL in .env.local, for example APP_URL=http://localhost:3000");
  const { port } = server;
  if (free === true) return result(name, true, "blocker", `${port} is free`);
  if (free === "EACCES") {
    return result(name, false, "blocker", `Not allowed to listen on port ${port}`, "Use a port above 1024: set APP_URL=http://localhost:3000 in .env.local.");
  }
  if (typeof free === "string" && free !== "EADDRINUSE") {
    return result(name, false, "blocker", `Could not use port ${port} (${free})`, "Pick another port in APP_URL in .env.local.");
  }
  return result(name, false, "blocker", `Port ${port} is already in use`, `Stop the other program on port ${port}, or set a different port in APP_URL in .env.local.`);
}

/** Probe: can a TCP server listen on this port? Resolves true, or an error code string. */
export function isPortFree(port, host, listen = net) {
  return new Promise((resolve) => {
    const server = listen.createServer();
    server.once("error", (error) => resolve(error && typeof error.code === "string" ? error.code : "ERROR"));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, host ?? undefined);
  });
}

// ---------------------------------------------------------------- data folder

/**
 * `dir` is the data folder, or null when the database is not a file. `probe` is the result of
 * probeDirectory: { exists, writable, error }.
 */
export function checkDataFolder({ dir, probe }) {
  const name = "Data folder";
  if (dir === null) return result(name, true, "blocker", "Not a file database, so there is no data folder to check");
  if (probe.writable) return result(name, true, "blocker", `${dir} is writable`);
  const why = probe.error ? ` (${probe.error})` : "";
  return result(name, false, "blocker", `${dir} ${probe.exists ? "is not writable" : "cannot be created"}${why}`, "Change DATABASE_URL in .env.local to a folder you can write to, or fix the folder's permissions.");
}

/**
 * Probe: create the folder if it is missing (the app would do the same on its first start), then
 * write and delete a temp file in it. `fs` is replaceable for tests.
 */
export function probeDirectory(dir, fs = { mkdirSync, writeFileSync, rmSync }) {
  const probeFile = path.join(dir, `.egg-doctor-${process.pid}-${Date.now()}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    return { exists: false, writable: false, error: errorCode(error) };
  }
  try {
    fs.writeFileSync(probeFile, "ok");
    fs.rmSync(probeFile, { force: true });
    return { exists: true, writable: true, error: null };
  } catch (error) {
    return { exists: true, writable: false, error: errorCode(error) };
  }
}

const errorCode = (error) => (error && typeof error.code === "string" ? error.code : error instanceof Error ? error.message : "unknown error");

// ------------------------------------------------------------ system and misc

const OS_NAMES = { win32: "Windows", darwin: "macOS", linux: "Linux" };

/** Never a blocker: it only reports which system this is. */
export function checkOs({ platform }) {
  const name = "Operating system";
  const known = OS_NAMES[platform];
  if (known) return result(name, true, "warning", known);
  return result(name, false, "warning", `${platform} is not tested`, "Egg is tested on Windows, macOS and Linux. It may still work here.");
}

export function checkDatabaseUrl({ url }) {
  const name = "Database";
  const text = String(url ?? "").trim() || DEFAULT_DATABASE_URL;
  if (text.startsWith("file::memory:")) {
    return result(name, false, "warning", "DATABASE_URL is in memory: everything is lost when Egg stops", "Use DATABASE_URL=file:./data/egg.db to keep your data on disk.");
  }
  if (text.startsWith("file:")) return result(name, true, "warning", `${text.split("?")[0]} (one file, migrations run on start)`);
  return result(name, false, "warning", "DATABASE_URL is not a file: URL, so this check cannot test saving to disk", "Use DATABASE_URL=file:./data/egg.db for a database on this computer.");
}

// ------------------------------------------------------------ sign-in options

const isOn = (env, key) => ["1", "true"].includes(String(env?.[key] ?? "").trim().toLowerCase());
const isSet = (env, key) => String(env?.[key] ?? "").trim() !== "";
/** The three values that switch on a generic OpenID Connect provider. config.ts takes all three or none. */
const OIDC_KEYS = ["AUTH_OIDC_ISSUER", "AUTH_OIDC_CLIENT_ID", "AUTH_OIDC_CLIENT_SECRET"];
const oidcComplete = (env) => OIDC_KEYS.every((key) => isSet(env, key));
/** Password, email-code or OpenID Connect sign-in: the ways a new person can pick their own credentials. */
const selfServiceSignUp = (env) => isOn(env, "PASSWORD_ACCOUNTS") || isOn(env, "EMAIL_CODE_SIGNIN") || oidcComplete(env);
const parseUrl = (text) => {
  try {
    return new URL(String(text ?? "").trim());
  } catch {
    return null;
  }
};
/** APP_URL as a URL object, or null when it is not a web address (the Port check reports that). */
const appUrl = (env) => {
  const server = resolveServer(env?.APP_URL);
  return server.ok ? new URL(server.url) : null;
};

/**
 * Can anyone sign in? A production build ignores DEV_LOGIN, so a fresh `pnpm run setup` file
 * alone gives no way in. `dev` is true when started with --dev.
 * LOCAL_MODE follows the rules in src/server/config.ts: it needs a LOCAL_MODE_SECRET of 32 or more
 * characters, and a loopback APP_URL unless LOCAL_MODE_ALLOW_REMOTE is on. Otherwise the server
 * refuses to start, so that is a blocker and no other sign-in method is consulted.
 */
export function checkSignIn({ env, dev }) {
  const name = "Sign-in";
  const on = (key) => ["1", "true"].includes(String(env?.[key] ?? "").trim().toLowerCase());
  const set = (key) => String(env?.[key] ?? "").trim() !== "";
  if (on("LOCAL_MODE")) {
    if (String(env?.LOCAL_MODE_SECRET ?? "").length < MIN_SECRET_LENGTH) {
      return result(name, false, "blocker", `LOCAL_MODE is on but LOCAL_MODE_SECRET is missing or shorter than ${MIN_SECRET_LENGTH} characters`, "Add LOCAL_MODE_SECRET=<32 or more random characters> to .env.local.");
    }
    let host = null;
    try {
      host = new URL(String(env?.APP_URL ?? "").trim() || DEFAULT_APP_URL).hostname;
    } catch {
      host = null;
    }
    const loopback = host !== null && isLoopbackHost(host);
    if (!loopback && !on("LOCAL_MODE_ALLOW_REMOTE")) {
      return result(name, false, "blocker", "LOCAL_MODE needs APP_URL to be localhost or 127.0.0.1", "Set APP_URL=http://localhost:3000 in .env.local, or set LOCAL_MODE_ALLOW_REMOTE=1 only if you control who can reach the site.");
    }
    return result(name, true, "warning", "LOCAL_MODE is on: sign in on this computer");
  }
  if (set("HACKCLUB_CLIENT_ID") && set("HACKCLUB_CLIENT_SECRET")) return result(name, true, "warning", "Sign-in with Hack Club Auth is set up");
  if (oidcComplete(env)) return result(name, true, "warning", "Sign-in with OpenID Connect is set up");
  if (on("PASSWORD_ACCOUNTS")) return result(name, true, "warning", "Email and password sign-in is on");
  if (on("EMAIL_CODE_SIGNIN")) {
    const mail = set("EMAIL_WEBHOOK_URL") ? "EMAIL_WEBHOOK_URL" : "the SMTP settings saved in Egg";
    return result(name, true, "warning", `Sign-in by email code is on (it sends mail through ${mail})`);
  }
  if (dev && on("DEV_LOGIN")) return result(name, true, "warning", "DEV_LOGIN=1 (development sign-in)");
  return result(name, false, "warning", "No way to sign in is set up", "Add LOCAL_MODE=1 for one person on this computer, or set PASSWORD_ACCOUNTS=1, EMAIL_CODE_SIGNIN=1 (with mail set up), the AUTH_OIDC_* values, or the Hack Club Auth keys.");
}

/**
 * Rate limits key on the client address. With TRUST_PROXY off there is no address, so sign-in and
 * token guesses are not throttled per client. Only a proxy that sets X-Forwarded-For should change that.
 */
export function checkProxy({ env }) {
  const name = "Rate limits";
  const v = String(env?.TRUST_PROXY ?? "").trim().toLowerCase();
  if (v === "1" || v === "true") return result(name, true, "warning", "TRUST_PROXY is on: limits use the address from the proxy");
  return result(
    name,
    false,
    "warning",
    "TRUST_PROXY is off: sign-in and token guesses are not limited per address",
    "Set TRUST_PROXY=1 only if a reverse proxy in front of Egg sets X-Forwarded-For. Otherwise leave it off."
  );
}

// ------------------------------------------------------- sign-in settings

/**
 * OpenID Connect (AUTH_OIDC_*). A partial setup is refused by config.ts, so it is a blocker. The
 * issuer must be https; plain http is allowed only for a local address used while testing.
 */
export function checkOidc({ env }) {
  const name = "OpenID Connect";
  const missing = OIDC_KEYS.filter((key) => !isSet(env, key));
  if (missing.length === OIDC_KEYS.length) return result(name, true, "blocker", "Not set up");
  if (missing.length > 0) {
    return result(name, false, "blocker", `Partly set up, missing ${missing.join(", ")}`, `Set ${OIDC_KEYS.join(", ")} together in .env.local, or remove all three.`);
  }
  const issuer = parseUrl(env.AUTH_OIDC_ISSUER);
  if (!issuer) {
    return result(name, false, "blocker", "AUTH_OIDC_ISSUER is not a web address", "Set AUTH_OIDC_ISSUER to the provider's address, for example https://login.example.com");
  }
  const secure = issuer.protocol === "https:" || (issuer.protocol === "http:" && isLoopbackHost(issuer.hostname));
  if (!secure) {
    return result(name, false, "blocker", "AUTH_OIDC_ISSUER must use https", "Use an https:// address. Plain http is accepted only for localhost while testing.");
  }
  return result(name, true, "blocker", `Set up with ${issuer.origin}`);
}

/** LOCAL_MODE is the one-person setup. config.ts refuses it next to OpenID Connect, Hack Club keys or password accounts. */
export function checkLocalMode({ env }) {
  const name = "Local mode";
  if (!isOn(env, "LOCAL_MODE")) return result(name, true, "blocker", "Off");
  const others = [];
  if (oidcComplete(env)) others.push("AUTH_OIDC_*");
  if (isSet(env, "HACKCLUB_CLIENT_ID") || isSet(env, "HACKCLUB_CLIENT_SECRET")) others.push("the HACKCLUB_CLIENT_ values");
  if (isOn(env, "PASSWORD_ACCOUNTS")) others.push("PASSWORD_ACCOUNTS=1");
  if (others.length === 0) return result(name, true, "blocker", "On, with no other sign-in settings");
  return result(name, false, "blocker", `LOCAL_MODE cannot be combined with ${others.join(" or ")}`, "Turn LOCAL_MODE off to run an instance with several accounts, or remove the other sign-in settings.");
}

/**
 * Password and email-code accounts and identity providers (Hack Club Auth too) can create accounts while SIGNUP_MODE
 * is open. On a public address anyone who can reach the site can join, so that is a warning. Invite-only mode
 * requires an email-matched invitation; closed mode stops new accounts and leaves existing ones working.
 */
export function checkSignupMode({ env }) {
  const name = "Sign-ups";
  const mode = String(env?.SIGNUP_MODE ?? "");
  if (mode.trim() && !["open", "invite_only", "closed"].includes(mode)) {
    return result(name, false, "blocker", "SIGNUP_MODE is not one of open, invite_only or closed", "Set SIGNUP_MODE=open, invite_only or closed (lower case), or remove the line.");
  }
  const hackClub = isSet(env, "HACKCLUB_CLIENT_ID") && isSet(env, "HACKCLUB_CLIENT_SECRET");
  if (!selfServiceSignUp(env) && !hackClub) return result(name, true, "warning", "Nothing to check: no sign-in method that creates accounts");
  if (mode === "closed") return result(name, true, "warning", "Closed: new accounts are refused");
  if (mode === "invite_only") return result(name, true, "warning", "Invite-only: new accounts need a valid email-matched invitation");
  const url = appUrl(env);
  if (!url) return result(name, true, "warning", "Nothing to check: APP_URL is not a web address");
  if (isLoopbackHost(url.hostname)) return result(name, true, "warning", "Open, on a local address");
  return result(name, false, "warning", "Anyone who can reach this site can make an account (SIGNUP_MODE is open)", "Set SIGNUP_MODE=closed once your people have joined.");
}

/**
 * A production build marks the sign-in cookie Secure, so a browser drops it on a plain http public
 * address. The development server does not, but passwords still cross the network in clear text.
 * Local addresses are exempt. `dev` is true when started with --dev.
 */
export function checkPlainHttp({ env, dev = false }) {
  const name = "Connection";
  const url = appUrl(env);
  const exposed = url !== null && url.protocol === "http:" && !isLoopbackHost(url.hostname);
  if (exposed && !dev) {
    return result(name, false, "warning", "APP_URL is http on a public address: browsers drop the sign-in cookie, and anything sent travels in clear text", "Serve Egg over https and set APP_URL to the https:// address.");
  }
  if (!exposed || !selfServiceSignUp(env)) return result(name, true, "warning", "APP_URL is https or a local address, or this is a development server");
  return result(name, false, "warning", "Passwords and sign-in cookies travel in clear text over http", "Serve Egg over https and set APP_URL to the https:// address.");
}

/** SETUP_TOKEN is optional. When it is set, config.ts needs at least 16 characters. */
export function checkSetupToken({ env }) {
  const name = "Setup token";
  const token = String(env?.SETUP_TOKEN ?? "").trim();
  if (token === "") return result(name, true, "blocker", "Not set: Egg prints a one-time code in the server log if there is no administrator");
  if (token.length < MIN_SETUP_TOKEN_LENGTH) {
    return result(name, false, "blocker", `SETUP_TOKEN is ${token.length} characters (needs at least ${MIN_SETUP_TOKEN_LENGTH})`, "Use a longer SETUP_TOKEN, or delete the line to get a code in the server log instead.");
  }
  return result(name, true, "blocker", "SETUP_TOKEN is set");
}

// -------------------------------------------------------- half-filled settings

/** The values config.ts needs before it treats the GitHub App as set up (githubConfigured). */
const GITHUB_KEYS = ["GITHUB_APP_ID", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY", "GITHUB_WEBHOOK_SECRET"];

/** The GitHub App is optional. A half-filled one silently stays off, so say what is missing. */
export function checkGitHubApp({ env }) {
  const name = "GitHub App";
  const missing = GITHUB_KEYS.filter((key) => !isSet(env, key));
  if (missing.length === GITHUB_KEYS.length && !isSet(env, "GITHUB_APP_SLUG")) {
    return result(name, true, "warning", "Not set up (only needed for private repositories and deploy on push)");
  }
  if (missing.length > 0) {
    return result(name, false, "warning", `Partly set up, so it stays off. Missing ${missing.join(", ")}`, "Add the missing lines to .env.local (see the self-host guide, \"Set up the GitHub App\"), or clear every GITHUB_ line.");
  }
  if (!/^\d+$/.test(String(env.GITHUB_APP_ID).trim())) {
    return result(name, false, "warning", "GITHUB_APP_ID is not a number", "Copy the App ID (digits only, not the Client ID) from the App's settings page on GitHub.");
  }
  if (!/^\s*-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(String(env.GITHUB_APP_PRIVATE_KEY))) {
    return result(name, false, "warning", "GITHUB_APP_PRIVATE_KEY is not a private key", "Paste the whole .pem file, BEGIN line included, on one line with \\n between the lines.");
  }
  if (!isSet(env, "GITHUB_APP_SLUG")) {
    return result(name, false, "warning", "GITHUB_APP_SLUG is not set, so Egg cannot link to the App's install page", "Set GITHUB_APP_SLUG to the last part of the App's address, github.com/apps/<slug>.");
  }
  return result(name, true, "warning", "All values are set");
}

/** One of the two Hack Club keys on its own does nothing. Returns null when there is nothing to say. */
export function checkHackClubKeys({ env }) {
  const keys = ["HACKCLUB_CLIENT_ID", "HACKCLUB_CLIENT_SECRET"];
  const missing = keys.filter((key) => !isSet(env, key));
  if (missing.length !== 1) return null;
  return result("Hack Club Auth", false, "warning", `Partly set up, missing ${missing[0]}`, "Set both HACKCLUB_CLIENT_ID and HACKCLUB_CLIENT_SECRET, or clear both.");
}

/**
 * Mail server settings are saved inside Egg, not read from .env.local. Takes the file's values
 * only, so SMTP_ variables that other programs put in the shell are ignored. Null when fine.
 */
export function checkSmtpInEnvFile({ fileEnv }) {
  const keys = Object.keys(fileEnv ?? {}).filter((key) => /^SMTP_/i.test(key) && isSet(fileEnv, key));
  if (keys.length === 0) return null;
  return result("Mail server", false, "warning", `${keys.join(", ")} in .env.local ${keys.length === 1 ? "is" : "are"} ignored`, "Save the mail server with PUT /api/v1/smtp as an instance administrator, then delete the SMTP_ lines.");
}

// ------------------------------------------------------- values Egg refuses

/** On or off settings. A blank line is a value here, and src/server/config.ts refuses it. */
const ON_OFF_KEYS = ["LOCAL_MODE", "LOCAL_MODE_ALLOW_REMOTE", "PASSWORD_ACCOUNTS", "EMAIL_CODE_SIGNIN", "AUTH_OIDC_TRUST_EMAIL", "DEV_LOGIN", "TRUST_PROXY"];

const wholeNumber = (value, min, max = Infinity) => {
  const number = Number(value);
  return Number.isInteger(number) && number >= min && number <= max;
};
const atLeast = (length) => (value) => value.trim().length >= length;

/** Rules for settings where a blank line is refused too. */
const STRICT_RULES = [
  ...ON_OFF_KEYS.map((key) => [key, (v) => ["0", "1", "true", "false"].includes(v.trim().toLowerCase()), "0, 1, true or false"]),
  ...["APP_URL", "EMAIL_WEBHOOK_URL", "SECURITY_EVENT_WEBHOOK_URL"].map((key) => [key, (v) => URL.canParse(v), "a full web address"]),
  ["DATABASE_URL", (v) => v.trim() !== "", "a database address"],
  ["NEST_PORT", (v) => wholeNumber(v, 1), "a port number"],
];
/** Rules for settings where a blank line counts as not set. */
const OPTIONAL_RULES = [
  ["METRICS_TOKEN", atLeast(24), "at least 24 characters"],
  ["EMAIL_WEBHOOK_SECRET", atLeast(16), "at least 16 characters"],
  ["SECURITY_EVENT_WEBHOOK_SECRET", atLeast(16), "at least 16 characters"],
  ["BACKUP_SCHEDULE_HOURS", (v) => wholeNumber(v, 1, 168), "a whole number from 1 to 168"],
  ["BACKUP_KEEP", (v) => wholeNumber(v, 1), "a positive whole number"],
  ["BACKUP_DIR", (v) => !/[\p{Quotation_Mark}`]/u.test(v.trim()), "a path without quote characters"],
  ["AUTH_OIDC_NAME", (v) => v.trim().length <= 40, "40 characters at most"],
];

/**
 * config.ts reads every setting together, so one bad value stops Egg from working, even in a
 * feature that is off. APP_SECRET, sign-in, session and sign-up values have checks of their own.
 * Names the settings only, never their values.
 */
export function checkRefusedValues({ env }) {
  const name = "Setting values";
  const given = (key) => env?.[key] !== undefined;
  const failing = ([key, accepts]) => !accepts(String(env[key]));
  const bad = [
    ...STRICT_RULES.filter(([key]) => given(key)).filter(failing),
    ...OPTIONAL_RULES.filter(([key]) => isSet(env, key)).filter(failing),
  ].map(([key, , needs]) => `${key} (needs ${needs})`);
  // With local mode on, the Sign-in check reports its key.
  if (!isOn(env, "LOCAL_MODE") && given("LOCAL_MODE_SECRET") && String(env.LOCAL_MODE_SECRET).length < MIN_SECRET_LENGTH) {
    bad.push(`LOCAL_MODE_SECRET (needs at least ${MIN_SECRET_LENGTH} characters)`);
  }
  if (isSet(env, "TURNSTILE_SITE_KEY") !== isSet(env, "TURNSTILE_SECRET_KEY")) {
    bad.push("TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY (needs both, or neither)");
  }
  if (bad.length === 0) return result(name, true, "blocker", "No value that Egg would refuse");
  return result(name, false, "blocker", `Egg refuses ${bad.join(", ")}`, "Correct each one in .env.local, or remove the line to use the default. For these, a blank line is not always the same as no line.");
}

/**
 * Backup configuration is optional and these are warnings. A value that config.ts refuses is also
 * reported by checkRefusedValues, as a blocker.
 * @param {{ env: Record<string, string | undefined>, hookIsExecutable?: boolean }} options
 */
export function checkBackupSettings({ env, hookIsExecutable }) {
  const checks = [];
  const schedule = String(env?.BACKUP_SCHEDULE_HOURS ?? "").trim();
  if (!schedule) {
    checks.push(result(
      "Automatic backups",
      false,
      "warning",
      "no automatic backups: set it or run deploy/backup.sh from cron",
      "Set BACKUP_SCHEDULE_HOURS to a whole number from 1 to 168, or schedule deploy/backup.sh.",
    ));
  } else {
    const hours = Number(schedule);
    const valid = Number.isInteger(hours) && hours >= 1 && hours <= 168;
    checks.push(valid
      ? result("Automatic backups", true, "warning", `Runs every ${hours} hour${hours === 1 ? "" : "s"}`)
      : result("Automatic backups", false, "warning", "BACKUP_SCHEDULE_HOURS must be an integer from 1 to 168", "Correct or unset BACKUP_SCHEDULE_HOURS."));
  }

  const keepValue = String(env?.BACKUP_KEEP ?? "").trim();
  const keep = keepValue ? Number(keepValue) : 14;
  const validKeep = Number.isInteger(keep) && keep >= 1;
  checks.push(validKeep
    ? result("Backup retention", true, "warning", `Keeps ${keep} local copies`)
    : result("Backup retention", false, "warning", "BACKUP_KEEP must be a positive whole number", "Correct or unset BACKUP_KEEP."));

  const directory = String(env?.BACKUP_DIR ?? "").trim();
  const validDirectory = !/[\p{Quotation_Mark}`]/u.test(directory);
  checks.push(validDirectory
    ? result("Backup directory", true, "warning", directory ? "Configured" : "Uses the database folder's backups directory")
    : result("Backup directory", false, "warning", "BACKUP_DIR cannot contain quote characters", "Choose a path without quote characters, or unset BACKUP_DIR."));

  const hook = String(env?.BACKUP_REMOTE_HOOK ?? "").trim();
  if (hook.includes("\0")) {
    checks.push(result("Remote backup hook", false, "warning", "BACKUP_REMOTE_HOOK contains an invalid null character", "Set it to an executable path or unset BACKUP_REMOTE_HOOK."));
  } else if (hook) {
    checks.push(hookIsExecutable === false
      ? result("Remote backup hook", false, "warning", "BACKUP_REMOTE_HOOK does not point to an executable file", "Set it to an executable path, make the file executable, or unset BACKUP_REMOTE_HOOK.")
      : result("Remote backup hook", true, "warning", "Configured"));
  }

  const s3 = readS3Config(env ?? {});
  if (s3) {
    checks.push(s3.ok
      ? result("S3 backup copies", true, "warning", `Copies go to ${describeTarget(s3.config)}`)
      : result("S3 backup copies", false, "warning", s3.problem, "Correct the BACKUP_S3_ settings, or remove them all to keep backups on this machine only."));
  }
  return checks;
}

/** In-app backups are egg-DATE-TIME.db.gz; deploy/backup.sh adds a process id and a counter. */
const BACKUP_FILE = /^egg-\d{8}[-T]\d{6}Z?(-\d+){0,2}\.db\.gz$/;

/**
 * Probe: does the database exist, and when was the newest backup in `dirs` written? Read only.
 * Returns { database: boolean, newest: number | null } with `newest` in milliseconds.
 */
export function probeBackups(databaseFile, dirs, fs = { existsSync, readdirSync, statSync }) {
  let newest = null;
  for (const dir of dirs) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue; // No such folder, or not readable: no backups to count there.
    }
    for (const name of names) {
      if (!BACKUP_FILE.test(name)) continue;
      try {
        const time = fs.statSync(path.join(dir, name)).mtimeMs;
        if (newest === null || time > newest) newest = time;
      } catch {
        // Removed by retention between listing and reading.
      }
    }
  }
  return { database: fs.existsSync(databaseFile), newest };
}

const STALE_BACKUP_HOURS = 7 * 24;

/** `probe` comes from probeBackups. `now` is in milliseconds. */
export function checkLatestBackup({ probe, env, now }) {
  const name = "Latest backup";
  if (!probe.database) return result(name, true, "warning", "No database yet, so there is nothing to back up");
  const fix = "Run `sh deploy/backup.sh` from the repository root, or set BACKUP_SCHEDULE_HOURS=24 and restart Egg.";
  if (probe.newest === null) return result(name, false, "warning", "No backup file found in the backup folders", fix);
  const hours = Math.max(0, Math.floor((now - probe.newest) / 3_600_000));
  const age = hours < 48 ? `${hours} hour${hours === 1 ? "" : "s"}` : `${Math.floor(hours / 24)} days`;
  const schedule = Number(String(env?.BACKUP_SCHEDULE_HOURS ?? "").trim()) || 0;
  if (hours > Math.max(STALE_BACKUP_HOURS, schedule * 2)) return result(name, false, "warning", `The newest backup is ${age} old`, fix);
  return result(name, true, "warning", `The newest backup is ${age} old`);
}

/** METRICS_TOKEN is optional; config.ts refuses it when set below 24 characters. */
export function checkMetricsToken({ env }) {
  const token = String(env?.METRICS_TOKEN ?? "").trim();
  if (!token || token.length >= 24) return null;
  return result(
    "Metrics token",
    false,
    "warning",
    `METRICS_TOKEN is ${token.length} characters (needs at least 24)`,
    "Use at least 24 characters for METRICS_TOKEN, or leave it blank to disable /api/metrics."
  );
}

function isNonPublicWebhookHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa")
  ) return true;

  const version = net.isIP(host);
  if (version === 4) {
    const [a, b] = host.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127);
  }
  if (version === 6) {
    if (host === "::" || host === "::1") return true;
    if (/^f[cd]/.test(host) || /^fe[89ab]/.test(host)) return true;
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
    return mapped ? isNonPublicWebhookHost(mapped[1]) : false;
  }
  return false;
}

/** Webhook destinations are optional; unsafe schemes and private hosts warn without blocking startup. */
export function checkWebhookUrls({ env, allowPrivate = false }) {
  const results = [];
  const destinations = [
    ["EMAIL_WEBHOOK_URL", "Email webhook", "EMAIL_WEBHOOK_SECRET"],
    ["SECURITY_EVENT_WEBHOOK_URL", "Security event webhook", "SECURITY_EVENT_WEBHOOK_SECRET"],
  ];
  const configuredSecrets = [];
  for (const [key, name, secretKey] of destinations) {
    const text = String(env?.[key] ?? "").trim();
    if (!text) continue;
    configuredSecrets.push(secretKey);
    let url;
    try {
      url = new URL(text);
    } catch {
      results.push(result(name, false, "warning", `${key} must be a valid https URL`, `Correct or unset ${key}.`));
      continue;
    }
    const problems = [];
    if (url.protocol !== "https:") problems.push("must use https");
    if (!allowPrivate && isNonPublicWebhookHost(url.hostname)) problems.push("must use a public host");
    const fix = [
      ...(url.protocol !== "https:" ? [`Use https for ${key}.`] : []),
      ...(!allowPrivate && isNonPublicWebhookHost(url.hostname) ? ["Use a public host, or pass --allow-private-webhooks for an intentional private destination."] : []),
    ].join(" ");
    results.push(
      problems.length === 0
        ? result(name, true, "warning", allowPrivate ? "Uses https; private destinations are allowed" : "Uses https and a public host")
        : result(name, false, "warning", `${key} ${problems.join(" and ")}`, fix)
    );
  }
  for (const secretKey of configuredSecrets) {
    const secret = String(env?.[secretKey] ?? "").trim();
    if (!secret) {
      results.push(result("Webhook signature", false, "warning", `${secretKey} is not set: requests are unsigned`, `Set ${secretKey} to a secret of at least 16 characters.`));
    } else if (secret.length < 16) {
      results.push(result("Webhook signature", false, "warning", `${secretKey} is shorter than 16 characters`, "Use a secret of at least 16 characters."));
    }
  }
  const emailSecret = String(env?.EMAIL_WEBHOOK_SECRET ?? "").trim();
  const eventSecret = String(env?.SECURITY_EVENT_WEBHOOK_SECRET ?? "").trim();
  if (emailSecret && emailSecret === eventSecret) {
    results.push(result("Webhook signature", false, "warning", "EMAIL_WEBHOOK_SECRET and SECURITY_EVENT_WEBHOOK_SECRET are the same", "Use two different secrets: whoever receives events must not be able to sign mail requests."));
  }
  return results;
}

// --------------------------------------------------------------------- output

export const hasBlocker = (results) => results.some((r) => !r.ok && r.severity === "blocker");

/** "pass", "warn" (does not stop anything) or "fail" (Egg cannot start). */
const statusOf = (r) => (r.ok ? "pass" : r.severity === "blocker" ? "fail" : "warn");

/** The same results for scripts. `ok` is false only when something fails, matching the exit code. */
export function formatJson(results) {
  const checks = results.map((r) => ({ name: r.name, status: statusOf(r), message: r.message, fix: r.fix }));
  const count = (status) => checks.filter((check) => check.status === status).length;
  return JSON.stringify({ ok: !hasBlocker(results), failures: count("fail"), warnings: count("warn"), checks }, null, 2) + "\n";
}

/** Plain text, one line per check, the fix on the line below a failure. */
export function formatResults(results) {
  const lines = [];
  for (const r of results) {
    const mark = r.ok ? "✓" : r.severity === "blocker" ? "✗" : "!";
    lines.push(`${mark} ${r.name}: ${r.message}`);
    if (!r.ok && r.fix) lines.push(`    Fix: ${r.fix}`);
  }
  const blockers = results.filter((r) => !r.ok && r.severity === "blocker").length;
  const warnings = results.filter((r) => !r.ok && r.severity !== "blocker").length;
  lines.push("");
  if (blockers > 0) lines.push(`${blockers} problem${blockers === 1 ? "" : "s"} to fix before Egg can start.`);
  else if (warnings > 0) lines.push(`Ready to start, with ${warnings} warning${warnings === 1 ? "" : "s"}.`);
  else lines.push("All checks passed.");
  return lines.join("\n") + "\n";
}
