import { createClient } from "@libsql/client";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useFreshDb } from "@/server/test/db";

// Restore check: a backup that lost a core table must fail verify-backup, not pass quietly.
const SCRIPT = path.resolve("scripts/verify-backup.mjs");

function run(file: string) {
  const result = spawnSync(process.execPath, [SCRIPT, file], { encoding: "utf8", env: { ...process.env, APP_SECRET: "" } });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

describe("verify-backup core table check", { timeout: 120_000 }, () => {
  let cleanup: () => Promise<void>;
  let work: string;
  let intact: string;

  /** A consistent copy of the test database, made the way backup.sh makes one, then optionally edited. */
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

  beforeAll(async () => {
    work = mkdtempSync(path.join(tmpdir(), "egg-verify-tables-test-"));
    const fresh = await useFreshDb();
    cleanup = fresh.cleanup;
    intact = await copyOf("intact.db");
  });

  afterAll(async () => {
    await cleanup();
    await rm(work, { recursive: true, force: true, maxRetries: 100, retryDelay: 100 }).catch(() => {});
  });

  it("lists every core table with its row count when all are present", () => {
    const result = run(intact);
    expect(result.status, result.out).toBe(0);
    expect(result.out).toMatch(/PASS row counts: users \d+, servers \d+, projects \d+, deployments \d+, domains \d+, env_vars \d+, jobs \d+/);
  });

  it("fails loudly and names the table when a core table is missing", async () => {
    const broken = await copyOf("no-jobs.db", "DROP TABLE jobs");
    const result = run(broken);
    expect(result.status).toBe(1);
    expect(result.out).toContain("FAIL row counts: missing table(s): jobs");
    expect(result.out).toContain("RESULT FAIL");
  });
});
