#!/usr/bin/env node
// Copy database backups to and from S3-compatible storage. deploy/backup.sh uses `put`;
// `list` and `get` are how a copy comes back for a restore. No dependencies, so plain Node runs it.
//
//   node web/scripts/backup-s3.mjs put <file.db.gz>
//   node web/scripts/backup-s3.mjs put --stdin <name.db.gz> < <file.db.gz>
//   node web/scripts/backup-s3.mjs list
//   node web/scripts/backup-s3.mjs get <name.db.gz> [destination]
//
// Settings are the BACKUP_S3_* variables, from the environment first, then from the repository's
// .env, then web/.env.local. Keys are never taken on the command line and never printed.
import { createWriteStream, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { S3_ENV_NAMES, describeTarget, downloadFile, listObjects, readS3Config, uploadFile } from "./s3-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.db\.gz$/;
const USAGE = `Usage:
  node web/scripts/backup-s3.mjs put <file.db.gz>
  node web/scripts/backup-s3.mjs put --stdin <name.db.gz>
  node web/scripts/backup-s3.mjs list
  node web/scripts/backup-s3.mjs get <name.db.gz> [destination]`;

/** Fill in missing BACKUP_S3_* settings from the env files Egg itself reads. */
export function loadSettings(env, root = ROOT) {
  const merged = { ...env };
  for (const file of [path.join(root, ".env"), path.join(root, "web", ".env.local")]) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=(.*)$/.exec(line);
      if (!match || !S3_ENV_NAMES.includes(match[1]) || String(merged[match[1]] ?? "").trim()) continue;
      const raw = match[2].trim();
      const quoted = /^(["'])([\s\S]*?)\1(?:\s+#.*)?$/.exec(raw);
      merged[match[1]] = quoted ? quoted[2] : raw.replace(/\s+#.*$/, "");
    }
  }
  return merged;
}

/**
 * @param {string[]} argv
 * @param {{ env?: Record<string, string | undefined>, root?: string, stdin?: import("node:stream").Readable,
 *   out?: (line: string) => void, err?: (line: string) => void }} [io]
 * @returns {Promise<number>} the exit code
 */
export async function run(argv, io = {}) {
  const out = io.out ?? ((line) => console.log(line));
  const err = io.err ?? ((line) => console.error(line));
  const [command, ...rest] = argv;
  const usage = () => {
    err(USAGE);
    return 2;
  };
  if (!["put", "list", "get"].includes(command ?? "")) return usage();

  const settings = readS3Config(loadSettings(io.env ?? process.env, io.root ?? ROOT));
  if (!settings) {
    err("Off-server copies are not set up: set BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_ACCESS_KEY_ID and BACKUP_S3_SECRET_ACCESS_KEY.");
    return 1;
  }
  if (!settings.ok) {
    err(`Off-server copy settings are not usable. ${settings.problem}.`);
    return 1;
  }
  const { config } = settings;

  try {
    if (command === "list") {
      if (rest.length) return usage();
      const objects = (await listObjects(config)).filter((object) => NAME.test(object.key.slice(config.prefix.length)));
      if (!objects.length) out(`No backups under ${describeTarget(config)}.`);
      for (const object of objects) out(`${object.key.slice(config.prefix.length)}  ${object.size} bytes  ${object.modified}`);
      return 0;
    }

    if (command === "get") {
      const [name, destination = name] = rest;
      if (!name || rest.length > 2 || !NAME.test(name)) return usage();
      await downloadFile(config, name, destination);
      out(`Saved ${destination}`);
      return 0;
    }

    const stdin = rest[0] === "--stdin";
    const given = stdin ? rest[1] : rest[0];
    if (!given || rest.length !== (stdin ? 2 : 1)) return usage();
    const name = path.basename(given);
    if (!NAME.test(name)) return usage();
    let work = null;
    try {
      let file = given;
      if (stdin) {
        work = await mkdtemp(path.join(tmpdir(), "egg-backup-s3-"));
        file = path.join(work, name);
        await pipeline(io.stdin ?? process.stdin, createWriteStream(file, { flags: "wx", mode: 0o600 }));
      }
      const { key, bytes } = await uploadFile(config, name, file);
      out(`Copied ${name} (${bytes} bytes) to ${config.bucket}/${key}`);
      return 0;
    } finally {
      if (work) await rm(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => {});
    }
  } catch (error) {
    // S3 errors carry a status and a short code only. File errors name a path on this machine.
    if (error?.code === "EEXIST") err(`Refusing to overwrite an existing file: ${error.path}`);
    else if (error?.code === "ENOENT" && error.path) err(`Not found: ${error.path}`);
    else err(error instanceof Error ? error.message : "The copy failed.");
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await run(process.argv.slice(2));
}
