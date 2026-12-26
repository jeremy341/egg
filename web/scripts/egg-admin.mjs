#!/usr/bin/env node
/** Host-side recovery commands for an Egg instance. */
import { createClient } from "@libsql/client";
import { createHash, randomBytes, randomUUID, scrypt as scryptCallback } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnvFile, DEFAULT_DATABASE_URL } from "./doctor-checks.mjs";

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PASSWORD_MIN_CHARS = 12;
const PASSWORD_MAX_BYTES = 256;
const SCRYPT_N = 1 << 15;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const PASSWORD_KEY_BYTES = 64;
const SCRYPT_MAXMEM = 128 * 1024 * 1024;

const USAGE = `Usage:
  pnpm run admin -- [--db <path>] list-users
  pnpm run admin -- [--db <path>] list-admins
  pnpm run admin -- [--db <path>] grant-admin <email-or-id>
  pnpm run admin -- [--db <path>] revoke-admin <email-or-id> [--force]
  pnpm run admin -- [--db <path>] set-password <email-or-id>
  pnpm run admin -- [--db <path>] revoke-sessions <email-or-id>
  pnpm run admin -- [--db <path>] login-link <email-or-id> [--minutes N]
  pnpm run admin -- [--db <path>] require-sso-off <organization-id-or-slug>`;

class CliError extends Error {}
class UsageError extends Error {}

function parseArgs(argv) {
  const positional = [];
  let dbPath;
  let force = false;
  let minutes;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--db") {
      if (dbPath !== undefined || !argv[i + 1] || argv[i + 1].startsWith("--")) {
        throw new UsageError("--db requires one path and may be specified once.");
      }
      dbPath = argv[++i];
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--minutes") {
      if (minutes !== undefined || !argv[i + 1] || argv[i + 1].startsWith("--")) {
        throw new UsageError("--minutes requires one value and may be specified once.");
      }
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1 || value > 1440) {
        throw new UsageError("--minutes must be a whole number from 1 to 1440.");
      }
      minutes = value;
    } else if (arg.startsWith("-")) {
      throw new UsageError(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  const [command, ...operands] = positional;
  const counts = {
    "list-users": 0,
    "list-admins": 0,
    "grant-admin": 1,
    "revoke-admin": 1,
    "set-password": 1,
    "revoke-sessions": 1,
    "login-link": 1,
    "require-sso-off": 1,
  };
  if (!command || !Object.hasOwn(counts, command)) throw new UsageError(command ? `Unknown command: ${command}` : "Missing command.");
  if (operands.length !== counts[command]) throw new UsageError(`${command} expects ${counts[command]} argument(s).`);
  if (operands.some((operand) => !operand.trim())) throw new UsageError("The account email or ID cannot be empty.");
  if (force && command !== "revoke-admin") throw new UsageError("--force is only available for revoke-admin.");
  if (minutes !== undefined && command !== "login-link") throw new UsageError("--minutes is only available for login-link.");
  return { command, operands, dbPath, force, minutes };
}

function readEnvironment() {
  let fromFile = {};
  try {
    fromFile = parseEnvFile(readFileSync(path.join(WEB_DIR, ".env.local"), "utf8"));
  } catch {
    // The operator may have supplied DATABASE_URL directly in the environment.
  }
  return { ...fromFile, ...Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined)) };
}

function filePathFromUrl(databaseUrl) {
  if (!databaseUrl.startsWith("file:") || databaseUrl.startsWith("file::memory:")) return null;
  const queryAt = databaseUrl.indexOf("?");
  const pathPart = queryAt === -1 ? databaseUrl : databaseUrl.slice(0, queryAt);
  const suffix = queryAt === -1 ? "" : databaseUrl.slice(queryAt);
  let file;
  if (pathPart.startsWith("file://")) {
    try {
      file = fileURLToPath(pathPart);
    } catch {
      file = pathPart.slice("file:".length);
    }
  } else {
    file = pathPart.slice("file:".length);
  }
  return { file: path.resolve(WEB_DIR, file), suffix };
}

async function openDatabase(overridePath, env) {
  let url;
  let localFile = null;
  if (overridePath !== undefined) {
    localFile = path.resolve(WEB_DIR, overridePath);
    url = `file:${localFile.replace(/\\/g, "/")}`;
  } else {
    const databaseUrl = String(env.DATABASE_URL || DEFAULT_DATABASE_URL).trim();
    const parsedFile = filePathFromUrl(databaseUrl);
    if (databaseUrl.startsWith("file::memory:")) {
      throw new CliError("The configured database is in memory; pass --db with the instance database file.");
    }
    if (parsedFile) {
      localFile = parsedFile.file;
      url = `file:${localFile.replace(/\\/g, "/")}${parsedFile.suffix}`;
    } else {
      url = databaseUrl;
    }
  }

  if (localFile) {
    if (!existsSync(localFile) || !statSync(localFile).isFile()) {
      throw new CliError(`Database file not found: ${localFile}`);
    }
  }
  const client = createClient({ url });
  if (localFile) {
    try {
      await client.execute("PRAGMA busy_timeout = 5000");
    } catch (error) {
      client.close();
      throw error;
    }
  }
  return client;
}

function objects(result) {
  return result.rows.map((row) => Object.fromEntries(result.columns.map((column, index) => [column, row[index]])));
}

function cleanCell(value) {
  return String(value ?? "").replace(/[\t\r\n\0]/g, " ").trim();
}

function signInKind(hackClubId) {
  const prefix = /^(pw|em|oidc|local|dev):/.exec(String(hackClubId ?? ""));
  return prefix?.[1] ?? "hackclub";
}

async function adminIds(db, configuredId) {
  const result = await db.execute("SELECT user_id FROM instance_admins");
  const ids = new Set(objects(result).map((row) => String(row.user_id)));
  if (configuredId) ids.add(configuredId);
  return ids;
}

async function allUsers(db) {
  const result = await db.execute(
    "SELECT id, name, email, hack_club_id, status FROM users ORDER BY name COLLATE NOCASE, id"
  );
  return objects(result);
}

function userLine(user, admins) {
  return [
    user.id,
    user.name,
    user.email,
    signInKind(user.hack_club_id),
    admins.has(String(user.id)) ? "yes" : "no",
    user.status === "suspended" ? "yes" : "no",
  ].map(cleanCell).join("\t");
}

async function listUsers(db, env) {
  const configuredId = String(env.SECURITY_REPORT_ADMIN_ID ?? "").trim();
  const admins = await adminIds(db, configuredId);
  console.log("id\tname\temail\tsign-in\tadmin\tbanned");
  for (const user of await allUsers(db)) console.log(userLine(user, admins));
}

async function listAdmins(db, env) {
  const configuredId = String(env.SECURITY_REPORT_ADMIN_ID ?? "").trim();
  const admins = await adminIds(db, configuredId);
  const users = await allUsers(db);
  const found = new Set();
  console.log("id\tname\temail\tsign-in\tadmin\tbanned");
  for (const user of users) {
    if (!admins.has(String(user.id))) continue;
    found.add(String(user.id));
    console.log(userLine(user, admins));
  }
  for (const id of admins) {
    if (found.has(id)) continue;
    console.log([id, "(account not found)", "", "", "yes", "no"].map(cleanCell).join("\t"));
  }
}

async function findUser(db, identifier) {
  const byId = objects(await db.execute({
    sql: "SELECT id, name, email, hack_club_id, status FROM users WHERE id = ? LIMIT 2",
    args: [identifier],
  }));
  if (byId.length === 1) return byId[0];

  const email = identifier.trim().toLowerCase();
  const byEmail = objects(await db.execute({
    sql: "SELECT id, name, email, hack_club_id, status FROM users WHERE lower(email) = ? ORDER BY id LIMIT 2",
    args: [email],
  }));
  if (byEmail.length > 1) throw new CliError("More than one account matches that email. Use the user ID.");
  if (byEmail.length === 1) return byEmail[0];
  throw new CliError("No account matches that email address or user ID.");
}

async function withWriteTransaction(db, action) {
  const transaction = await db.transaction("write");
  try {
    const result = await action(transaction);
    await transaction.commit();
    return result;
  } catch (error) {
    try {
      await transaction.rollback();
    } catch {
      // Keep the original operation error.
    }
    throw error;
  }
}

async function writeAudit(transaction, action, target, meta = null) {
  await transaction.execute({
    sql: `INSERT INTO audit_log (user_id, action, target, meta, level, org_id, at)
          VALUES (?, ?, ?, ?, 'instance', NULL, ?)`,
    args: ["host-cli", action, target, meta === null ? null : JSON.stringify(meta), Date.now()],
  });
}

async function grantAdmin(db, user) {
  await withWriteTransaction(db, async (transaction) => {
    await transaction.execute({
      sql: "INSERT INTO instance_admins (user_id, granted_by, granted_at) VALUES (?, NULL, ?) ON CONFLICT(user_id) DO NOTHING",
      args: [user.id, Date.now()],
    });
    await writeAudit(transaction, "host.grant_admin", user.id);
  });
  console.log(`Granted instance administration to ${cleanCell(user.name)}.`);
}

async function revokeAdmin(db, user, env, force) {
  const configuredId = String(env.SECURITY_REPORT_ADMIN_ID ?? "").trim();
  if (configuredId && configuredId === String(user.id)) {
    throw new CliError("The account set in SECURITY_REPORT_ADMIN_ID cannot be removed by this command.");
  }

  const changed = await withWriteTransaction(db, async (transaction) => {
    const [granted] = objects(await transaction.execute({
      sql: "SELECT user_id FROM instance_admins WHERE user_id = ?",
      args: [user.id],
    }));
    if (granted && !force) {
      const current = new Set(objects(await transaction.execute("SELECT user_id FROM instance_admins")).map((row) => String(row.user_id)));
      if (configuredId) current.add(configuredId);
      if (current.size <= 1) throw new CliError("Cannot revoke the last administrator without --force.");
    }
    const removed = await transaction.execute({
      sql: "DELETE FROM instance_admins WHERE user_id = ?",
      args: [user.id],
    });
    await writeAudit(transaction, "host.revoke_admin", user.id);
    return removed.rowsAffected > 0;
  });
  console.log(changed ? `Removed instance administration from ${cleanCell(user.name)}.` : "That account was not a granted administrator.");
}

function localPasswordProblem(password) {
  if (Array.from(password).length < PASSWORD_MIN_CHARS) return `Use at least ${PASSWORD_MIN_CHARS} characters.`;
  if (Buffer.byteLength(password, "utf8") > PASSWORD_MAX_BYTES) return `Use no more than ${PASSWORD_MAX_BYTES} bytes.`;
  return null;
}

function readHiddenPassword() {
  const input = process.stdin;
  if (!input.isTTY || typeof input.setRawMode !== "function") {
    return Promise.reject(new CliError("Set EGG_NEW_PASSWORD or run set-password from an interactive terminal."));
  }

  return new Promise((resolve, reject) => {
    let password = "";
    let finished = false;
    const wasRaw = input.isRaw;
    const finish = (error) => {
      if (finished) return;
      finished = true;
      input.removeListener("data", onData);
      input.removeListener("error", onError);
      try {
        input.setRawMode(Boolean(wasRaw));
      } catch {
        // A terminal that disappeared while reading cannot be restored.
      }
      input.pause();
      process.stdout.write("\n");
      if (error) reject(error);
      else resolve(password);
    };
    const onError = () => finish(new CliError("Could not read the password from the terminal."));
    const onData = (chunk) => {
      for (const char of String(chunk)) {
        if (char === "\r" || char === "\n") return finish();
        if (char === "\u0003") return finish(new CliError("Password entry cancelled."));
        if (char === "\u007f" || char === "\b") password = Array.from(password).slice(0, -1).join("");
        else if (char >= " ") password += char;
      }
    };

    process.stdout.write("New password (input hidden): ");
    try {
      input.setRawMode(true);
      input.setEncoding("utf8");
      input.resume();
      input.on("data", onData);
      input.on("error", onError);
    } catch {
      finish(new CliError("Could not read the password from the terminal."));
    }
  });
}

async function newPasswordFrom(env) {
  if (Object.hasOwn(env, "EGG_NEW_PASSWORD")) return String(env.EGG_NEW_PASSWORD ?? "");
  return readHiddenPassword();
}

function hashLocalPassword(password) {
  const salt = randomBytes(16);
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, PASSWORD_KEY_BYTES, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAXMEM,
    }, (error, derived) => {
      if (error) reject(error);
      else resolve(`scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64url")}$${Buffer.from(derived).toString("base64url")}`);
    });
  });
}

async function setPassword(db, user, env) {
  const kind = signInKind(user.hack_club_id);
  if (kind !== "pw" && kind !== "local") throw new CliError("set-password is only available for pw: and local: accounts.");
  const password = await newPasswordFrom(env);
  const problem = localPasswordProblem(password);
  if (problem) throw new CliError(problem);
  const passwordHash = await hashLocalPassword(password);
  const localOwner = kind === "local";

  const ended = await withWriteTransaction(db, async (transaction) => {
    const credentialRows = objects(await transaction.execute({
      sql: localOwner
        ? "SELECT id FROM local_auth_credentials WHERE user_id IS NULL ORDER BY created_at LIMIT 2"
        : "SELECT id FROM local_auth_credentials WHERE user_id = ? LIMIT 2",
      args: localOwner ? [] : [user.id],
    }));
    if (credentialRows.length > 1) throw new CliError("More than one password credential exists for this account; no change was made.");

    const now = Date.now();
    if (credentialRows.length === 1) {
      await transaction.execute({
        sql: "UPDATE local_auth_credentials SET password_hash = ?, updated_at = ? WHERE id = ?",
        args: [passwordHash, now, credentialRows[0].id],
      });
    } else {
      await transaction.execute({
        sql: "INSERT INTO local_auth_credentials (id, user_id, password_hash, recovery_key_hash, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?)",
        args: [randomUUID(), localOwner ? null : user.id, passwordHash, now, now],
      });
    }

    const revoked = await transaction.execute({ sql: "DELETE FROM sessions WHERE user_id = ?", args: [user.id] });
    const count = Number(revoked.rowsAffected);
    // A reset ends passkeys too: whoever had the account may have added their own. An older database has no table.
    const hasPasskeys = objects(await transaction.execute({ sql: "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'passkeys'", args: [] })).length > 0;
    const passkeys = hasPasskeys ? Number((await transaction.execute({ sql: "DELETE FROM passkeys WHERE user_id = ?", args: [user.id] })).rowsAffected) : 0;
    // API tokens and app grants too, for the same reason. An older database may not have every table.
    const tables = new Set(objects(await transaction.execute({ sql: "SELECT name FROM sqlite_master WHERE type = 'table'", args: [] })).map((row) => row.name));
    for (const table of ["oauth_grants", "oauth_tokens", "oauth_refresh_tokens", "oauth_codes"]) {
      if (tables.has(table)) await transaction.execute({ sql: `DELETE FROM ${table} WHERE user_id = ?`, args: [user.id] });
    }
    const tokens = tables.has("api_tokens")
      ? Number((await transaction.execute({ sql: "UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", args: [now, user.id] })).rowsAffected)
      : 0;
    await writeAudit(transaction, "host.set_password", user.id, { sessionsRevoked: count, passkeysRemoved: passkeys, tokensRevoked: tokens });
    return { count, passkeys, tokens };
  });
  console.log(`Password updated; revoked ${ended.count} session(s) and ${ended.tokens} API token(s), ended app access, and removed ${ended.passkeys} passkey(s).`);
}

async function revokeSessions(db, user) {
  const count = await withWriteTransaction(db, async (transaction) => {
    const removed = await transaction.execute({ sql: "DELETE FROM sessions WHERE user_id = ?", args: [user.id] });
    const revoked = Number(removed.rowsAffected);
    await writeAudit(transaction, "host.revoke_sessions", user.id, { sessionsRevoked: revoked });
    return revoked;
  });
  console.log(`Revoked ${count} session(s).`);
}

async function createLoginLink(db, user, requestedMinutes, env) {
  const minutes = requestedMinutes ?? 15;
  let appUrl;
  try {
    appUrl = new URL(String(env.APP_URL || "http://localhost:3000").trim());
  } catch {
    throw new CliError("APP_URL is not a valid URL.");
  }

  const token = randomBytes(32).toString("base64url");
  const now = Date.now();
  const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
  await withWriteTransaction(db, async (transaction) => {
    await transaction.execute({
      sql: `INSERT INTO login_links (id, user_id, token_hash, created_by, created_at, expires_at, used_at)
            VALUES (?, ?, ?, 'host-cli', ?, ?, NULL)`,
      args: [randomUUID(), user.id, tokenHash, now, now + minutes * 60_000],
    });
    await writeAudit(transaction, "host.login_link", user.id, { minutes });
  });

  appUrl.pathname = "/login/link";
  appUrl.search = "";
  appUrl.hash = "";
  appUrl.searchParams.set("token", token);
  console.log(appUrl.toString());
}

/** Stop an organization requiring SSO from the host, for when its owner cannot sign in through OpenID Connect. */
async function requireSsoOff(db, identifier) {
  const org = objects(await db.execute({
    sql: "SELECT id, name FROM organizations WHERE id = ? OR slug = ? ORDER BY id LIMIT 2",
    args: [identifier, identifier],
  }));
  if (org.length > 1) throw new CliError("More than one organization matches that. Use the organization ID.");
  if (org.length === 0) throw new CliError("No organization matches that ID or slug.");
  await withWriteTransaction(db, async (transaction) => {
    await transaction.execute({ sql: "UPDATE organizations SET require_sso = 0 WHERE id = ?", args: [org[0].id] });
    await transaction.execute({
      sql: `INSERT INTO audit_log (user_id, action, target, meta, level, org_id, at)
            VALUES ('host-cli', 'host.require_sso_off', ?, NULL, 'organization', ?, ?)`,
      args: [org[0].id, org[0].id, Date.now()],
    });
  });
  console.log(`Members of ${cleanCell(org[0].name)} may sign in without SSO again.`);
}

async function runCommand(db, parsed, env) {
  if (parsed.command === "require-sso-off") return requireSsoOff(db, parsed.operands[0].trim());
  if (parsed.command === "list-users") return listUsers(db, env);
  if (parsed.command === "list-admins") return listAdmins(db, env);

  const user = await findUser(db, parsed.operands[0].trim());
  if (parsed.command === "grant-admin") return grantAdmin(db, user);
  if (parsed.command === "revoke-admin") return revokeAdmin(db, user, env, parsed.force);
  if (parsed.command === "set-password") return setPassword(db, user, env);
  if (parsed.command === "revoke-sessions") return revokeSessions(db, user);
  if (parsed.command === "login-link") return createLoginLink(db, user, parsed.minutes, env);
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    return 2;
  }

  let db;
  try {
    const env = readEnvironment();
    db = await openDatabase(parsed.dbPath, env);
    await runCommand(db, parsed, env);
    return 0;
  } catch (error) {
    process.stderr.write(`${error instanceof CliError ? error.message : "Database operation failed."}\n`);
    return 1;
  } finally {
    if (db) db.close();
  }
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
