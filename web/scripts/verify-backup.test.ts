import { createClient } from "@libsql/client";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId, seal } from "@/server/crypto";
import * as schema from "@/server/db/schema";
import { useFreshDb } from "@/server/test/db";

const SCRIPT = path.resolve("scripts/verify-backup.mjs");
const SECRET = process.env.APP_SECRET as string; // set by src/server/test/setup.ts

function run(args: string[], env: Record<string, string | undefined> = {}) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete childEnv[key];
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: childEnv });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

function sha256(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

// Each check starts a Node process that loads libSQL, which is slow on Windows, so allow more than the default 20 s.
describe("verify-backup", { timeout: 120_000 }, () => {
  let cleanup: () => Promise<void>;
  let work: string;
  let backup: string;
  let serverId: string;

  beforeAll(async () => {
    work = mkdtempSync(path.join(tmpdir(), "egg-verify-backup-test-"));
    const fresh = await useFreshDb(); // runs the app's own migrations
    cleanup = fresh.cleanup;
    const { db } = fresh;

    const userId = newId();
    serverId = newId();
    await db.insert(schema.users).values({ id: userId, hackClubId: `hc-${userId}`, name: "Backup Test", createdAt: new Date() });
    await db.insert(schema.servers).values({
      id: serverId,
      userId,
      nestUsername: "backuptest",
      host: "nest.example.test",
      port: 22,
      publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItestkey backup-test",
      privateKeyEnc: seal("not a real key", `server:${serverId}`),
      keyFingerprint: "SHA256:backuptest",
      createdAt: new Date(),
    });

    backup = await copyOf("egg.db");
  });

  afterAll(async () => {
    await cleanup();
    // libSQL on Windows keeps a file locked for several seconds after close(), so retry for a while.
    await rm(work, { recursive: true, force: true, maxRetries: 100, retryDelay: 100 }).catch(() => {});
  });

  /** A consistent copy of the test database, made the way backup.sh makes one (VACUUM INTO), then optionally edited. */
  async function copyOf(name: string, edit?: string): Promise<string> {
    const file = path.join(work, name);
    const source = createClient({ url: process.env.DATABASE_URL as string });
    try {
      await source.execute(`VACUUM INTO '${file.replace(/\\/g, "/")}'`);
    } finally {
      source.close();
    }
    if (edit) {
      const copy = createClient({ url: `file:${file.replace(/\\/g, "/")}` });
      try {
        await copy.execute(edit);
      } finally {
        copy.close();
      }
    }
    return file;
  }

  it("passes a plain copy and a gzipped copy, and leaves the input unchanged", () => {
    const before = sha256(backup);
    const plain = run([backup], { APP_SECRET: SECRET });
    expect(plain.status, plain.out).toBe(0);
    expect(plain.out).toContain("PASS integrity_check: ok");
    expect(plain.out).toContain("PASS foreign_key_check: 0 violation(s)");
    expect(plain.out).toContain("PASS migrations: all");
    expect(plain.out).toContain("PASS row counts: users 1, servers 1, projects 0");
    expect(plain.out).toContain("APP_SECRET opens a server SSH key");
    expect(plain.out).toContain("RESULT PASS");
    expect(plain.out).not.toContain(SECRET);
    expect(sha256(backup)).toBe(before);

    const gz = path.join(work, "egg.db.gz");
    writeFileSync(gz, gzipSync(readFileSync(backup)));
    const compressed = run([gz], { APP_SECRET: SECRET });
    expect(compressed.status, compressed.out).toBe(0);
    expect(compressed.out).toContain("PASS gunzip");
    expect(compressed.out).toContain("RESULT PASS");
  });

  it("fails a truncated database file", () => {
    const bytes = readFileSync(backup);
    const truncated = path.join(work, "truncated.db");
    writeFileSync(truncated, bytes.subarray(0, Math.floor(bytes.length / 2)));
    const result = run([truncated], { APP_SECRET: SECRET });
    expect(result.status, result.out).toBe(1);
    expect(result.out).toContain("FAIL");
    expect(result.out).toContain("RESULT FAIL");
  });

  it("fails a gzip file that was cut short", () => {
    const gz = gzipSync(readFileSync(backup));
    const truncated = path.join(work, "cut-short.db.gz");
    writeFileSync(truncated, gz.subarray(0, gz.length - 64));
    const result = run([truncated], { APP_SECRET: SECRET });
    expect(result.status, result.out).toBe(1);
    expect(result.out).toContain("FAIL gunzip");
  });

  it("fails a file that is not a database", () => {
    const garbage = path.join(work, "garbage.db");
    writeFileSync(garbage, "this is not a database\n".repeat(200));
    const result = run([garbage], { APP_SECRET: SECRET });
    expect(result.status, result.out).toBe(1);
    expect(result.out).toContain("FAIL sqlite file");
  });

  it("fails an empty file", () => {
    const empty = path.join(work, "empty.db");
    writeFileSync(empty, "");
    const result = run([empty], { APP_SECRET: SECRET });
    expect(result.status, result.out).toBe(1);
  });

  it("says when the backup is newer than this code", async () => {
    const newer = await copyOf(
      "newer.db",
      "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('from-a-later-release', 99999999999999)",
    );
    const result = run([newer], { APP_SECRET: SECRET });
    expect(result.status, result.out).toBe(1);
    expect(result.out).toContain("backup is newer than this code");
  });

  it("fails a newer backup even when its migration row count matches this code", async () => {
    const newer = await copyOf(
      "newer-same-count.db",
      "UPDATE __drizzle_migrations SET created_at = 99999999999999 WHERE created_at = (SELECT MAX(created_at) FROM __drizzle_migrations)",
    );
    const result = run([newer], { APP_SECRET: SECRET });
    expect(result.status, result.out).toBe(1);
    expect(result.out).toContain("backup is newer than this code");
  });

  it("reports how many migrations the app will apply on start", async () => {
    const behind = await copyOf(
      "behind.db",
      "DELETE FROM __drizzle_migrations WHERE created_at = (SELECT MAX(created_at) FROM __drizzle_migrations)",
    );
    const result = run([behind], { APP_SECRET: SECRET });
    expect(result.status, result.out).toBe(0);
    expect(result.out).toContain("PASS migrations: 1 migrations behind, the app will migrate on start");
  });

  it("exits 2 on usage errors", () => {
    expect(run([]).status).toBe(2);
    expect(run([backup, backup]).status).toBe(2);
    expect(run(["--bogus", backup]).status).toBe(2);
    expect(run([path.join(work, "missing.db")]).status).toBe(2);
  });

  it("fails when APP_SECRET is wrong, without printing either secret", () => {
    const wrong = "w".repeat(40);
    const result = run([backup], { APP_SECRET: wrong });
    expect(result.status, result.out).toBe(1);
    expect(result.out).toContain("FAIL sealed value: APP_SECRET does not open a server SSH key");
    expect(result.out).not.toContain(wrong);
    expect(result.out).not.toContain(SECRET);
  });

  it("fails with --app-secret-env when APP_SECRET is not set", () => {
    const result = run([backup, "--app-secret-env"], { APP_SECRET: undefined });
    expect(result.status, result.out).toBe(1);
    expect(result.out).toContain("APP_SECRET is not set in the environment (--app-secret-env)");
  });

  it("skips the sealed-value check without APP_SECRET, and still passes the other checks", () => {
    const result = run([backup], { APP_SECRET: undefined });
    expect(result.status, result.out).toBe(0);
    expect(result.out).toContain("SKIP sealed value");
    expect(result.out).toContain("RESULT PASS");
  });
});
