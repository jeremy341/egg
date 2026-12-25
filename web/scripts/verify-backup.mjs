#!/usr/bin/env node
/**
 * Checks that an Egg database backup can be opened and used by this version of the code.
 *
 *   node scripts/verify-backup.mjs <backup-file.db|.db.gz> [--app-secret-env]
 *
 * It works on a temporary copy and never changes the file you pass in. Checks, in order:
 *   - the file is an SQLite database (a .gz is decompressed to a temporary folder first)
 *   - PRAGMA integrity_check returns "ok"
 *   - PRAGMA foreign_key_check finds no violations
 *   - the Drizzle migrations table exists, and its count and latest timestamp are compared
 *     with the local migration history (a newer backup fails; an older one is reported and passes)
 *   - the core tables exist (users, servers, projects, deployments, domains, env_vars, jobs),
 *     and their row counts are printed; a missing table fails the check
 *   - one sealed value opens with APP_SECRET from the environment (see web/src/server/crypto.ts)
 *
 * Without --app-secret-env, the sealed-value check is skipped when APP_SECRET is not set.
 * With --app-secret-env, a missing APP_SECRET fails the check instead.
 *
 * Exit codes: 0 when every required check passes, 1 when one fails, 2 for a usage error.
 * Secret values (APP_SECRET, decrypted data) are never printed.
 */
import { createDecipheriv, hkdfSync } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";

const USAGE = "usage: node scripts/verify-backup.mjs <backup-file.db|.db.gz> [--app-secret-env]";
const DRIZZLE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "drizzle");
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "latin1");

// Must match web/src/server/crypto.ts. A sealed value is "v1.<iv>.<tag>.<ciphertext>", base64url.
const SEAL_VERSION = "v1";

function parseArgs(argv) {
  const files = [];
  let requireSecret = false;
  for (const arg of argv) {
    if (arg === "--app-secret-env") requireSecret = true;
    else if (arg.startsWith("-")) return { error: `unknown option: ${arg}` };
    else files.push(arg);
  }
  if (files.length === 0) return { error: "missing backup file" };
  if (files.length > 1) return { error: "expected one backup file" };
  return { file: files[0], requireSecret };
}

/** Throws when the value does not open with this secret. The plaintext is discarded. */
function checkSealed(sealed, context, secret) {
  const [version, iv, tag, ct] = sealed.split(".");
  if (version !== SEAL_VERSION || !iv || !tag || ct === undefined) throw new Error("unrecognised sealed value");
  const key = Buffer.from(
    hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.from("nest-deploy-salt"), Buffer.from("nest-deploy secrets v1"), 32),
  );
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAAD(Buffer.from(context, "utf8"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]);
}

async function hasSqliteHeader(file) {
  const handle = await open(file, "r");
  try {
    const buf = Buffer.alloc(SQLITE_HEADER.length);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return bytesRead === buf.length && buf.equals(SQLITE_HEADER);
  } finally {
    await handle.close();
  }
}

async function tableExists(db, name) {
  const result = await db.execute({ sql: "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", args: [name] });
  return result.rows.length > 0;
}

async function countRows(db, table) {
  const result = await db.execute(`SELECT COUNT(*) AS n FROM "${table}"`);
  return Number(result.rows[0][0]);
}

// One sealed column per source. The context strings must match the code that seals them.
const SEALED_SOURCES = [
  {
    table: "servers",
    sql: 'SELECT id, private_key_enc AS sealed FROM servers WHERE private_key_enc IS NOT NULL LIMIT 1',
    source: "a server SSH key",
    context: (row) => `server:${row.id}`,
  },
  {
    table: "ssh_keys",
    sql: 'SELECT id, private_key_enc AS sealed FROM ssh_keys WHERE private_key_enc IS NOT NULL LIMIT 1',
    source: "a generated SSH key",
    context: (row) => `sshkey:${row.id}`,
  },
  {
    table: "env_vars",
    sql: 'SELECT project_id, "key", target, value_enc AS sealed FROM env_vars LIMIT 1',
    source: "an environment variable",
    context: (row) => `env:${row.project_id}:${row.key}:${row.target}`,
  },
];

async function findSealedSample(db) {
  for (const source of SEALED_SOURCES) {
    if (!(await tableExists(db, source.table))) continue;
    const result = await db.execute(source.sql);
    if (result.rows.length === 0) continue;
    const row = result.rows[0];
    const named = Object.fromEntries(result.columns.map((column, index) => [column, row[index]]));
    return { sealed: String(named.sealed), context: source.context(named), source: source.source };
  }
  return null;
}

function oneLine(text, max = 200) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.error) {
    process.stderr.write(`${args.error}\n${USAGE}\n`);
    return 2;
  }

  const input = path.resolve(args.file);
  let info;
  try {
    info = await stat(input);
  } catch {
    process.stderr.write(`No such file: ${args.file}\n${USAGE}\n`);
    return 2;
  }
  if (!info.isFile()) {
    process.stderr.write(`Not a file: ${args.file}\n${USAGE}\n`);
    return 2;
  }

  const results = [];
  const record = (ok, name, detail) => {
    results.push({ ok });
    console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${oneLine(detail)}`);
  };
  const skip = (name, detail) => {
    results.push({ ok: true });
    console.log(`SKIP ${name}: ${oneLine(detail)}`);
  };
  // A check that throws is a failed check, not a crash.
  const attempt = async (name, fn) => {
    try {
      await fn();
    } catch (error) {
      record(false, name, `could not run (${error instanceof Error ? error.message : String(error)})`);
    }
  };

  const work = await mkdtemp(path.join(tmpdir(), "egg-verify-backup-"));
  let db;
  try {
    const copy = path.join(work, "restore-check.db");

    if (input.endsWith(".gz")) {
      try {
        await pipeline(createReadStream(input), createGunzip(), createWriteStream(copy, { flags: "wx", mode: 0o600 }));
        record(true, "gunzip", "decompressed a temporary copy");
      } catch (error) {
        record(false, "gunzip", `not a readable gzip file (${error instanceof Error ? error.message : String(error)})`);
        return finish(results);
      }
    } else {
      await copyFile(input, copy);
    }

    if (!(await hasSqliteHeader(copy))) {
      record(false, "sqlite file", "not an SQLite database (a compressed copy must end in .db.gz)");
      return finish(results);
    }

    try {
      // Loaded here, not at the top, so a file that is plainly not a database fails fast.
      const { createClient } = await import("@libsql/client");
      db = createClient({ url: `file:${copy.replace(/\\/g, "/")}` });
      await db.execute("SELECT 1");
    } catch (error) {
      record(false, "open", `could not open the database (${error instanceof Error ? error.message : String(error)})`);
      return finish(results);
    }

    await attempt("integrity_check", async () => {
      const result = await db.execute("PRAGMA integrity_check");
      const lines = result.rows.map((row) => String(row[0]));
      const ok = lines.length === 1 && lines[0] === "ok";
      record(ok, "integrity_check", ok ? "ok" : `${lines.length} problem line(s), first: ${lines[0]}`);
    });

    await attempt("foreign_key_check", async () => {
      const result = await db.execute("PRAGMA foreign_key_check");
      record(result.rows.length === 0, "foreign_key_check", `${result.rows.length} violation(s)`);
    });

    await attempt("migrations", async () => {
      if (!(await tableExists(db, "__drizzle_migrations"))) {
        record(false, "migrations", "no __drizzle_migrations table, so this is not an Egg database");
        return;
      }
      const { readMigrationFiles } = await import("drizzle-orm/migrator");
      const migrations = readMigrationFiles({ migrationsFolder: DRIZZLE_DIR });
      const files = migrations.length;
      const latest = Math.max(...migrations.map((migration) => migration.folderMillis));
      const { rows: [history] } = await db.execute("SELECT COUNT(*) AS applied, MAX(created_at) AS latest FROM __drizzle_migrations");
      const applied = Number(history.applied);
      if (Number(history.latest) > latest || applied > files) {
        record(false, "migrations", "backup is newer than this code; restore it with a matching or newer Egg release");
      } else if (applied < files) {
        record(true, "migrations", `${files - applied} migrations behind, the app will migrate on start`);
      } else {
        record(true, "migrations", `all ${files} migrations applied`);
      }
    });

    await attempt("row counts", async () => {
      // Every table a restore must have. A backup missing one of these is not a usable Egg database.
      const tables = ["users", "servers", "projects", "deployments", "domains", "env_vars", "jobs"];
      const missing = [];
      const counts = [];
      for (const table of tables) {
        if (!(await tableExists(db, table))) {
          missing.push(table);
          continue;
        }
        counts.push(`${table} ${await countRows(db, table)}`);
      }
      if (missing.length > 0) record(false, "row counts", `missing table(s): ${missing.join(", ")}`);
      else record(true, "row counts", counts.join(", "));
    });

    await attempt("sealed value", async () => {
      const secret = process.env.APP_SECRET || "";
      if (!secret) {
        if (args.requireSecret) record(false, "sealed value", "APP_SECRET is not set in the environment (--app-secret-env)");
        else skip("sealed value", "APP_SECRET is not set in the environment, so the check was not run");
        return;
      }
      const sample = await findSealedSample(db);
      if (!sample) {
        skip("sealed value", "this backup has no sealed value to test");
        return;
      }
      try {
        checkSealed(sample.sealed, sample.context, secret);
        record(true, "sealed value", `APP_SECRET opens ${sample.source}`);
      } catch {
        record(false, "sealed value", `APP_SECRET does not open ${sample.source} (wrong APP_SECRET, or the wrong backup)`);
      }
    });

    return finish(results);
  } finally {
    if (db) db.close();
    try {
      // On Windows libSQL keeps the file locked for several seconds after close(), so retry for a while.
      await rm(work, { recursive: true, force: true, maxRetries: 100, retryDelay: 100 });
    } catch {
      process.stderr.write(`Could not remove the temporary folder ${work}\n`);
    }
  }
}

function finish(results) {
  const failed = results.filter((r) => !r.ok).length;
  if (failed > 0) {
    console.log(`RESULT FAIL: ${failed} required check(s) failed`);
    return 1;
  }
  console.log("RESULT PASS: all required checks passed");
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    process.stderr.write(`Unexpected error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
