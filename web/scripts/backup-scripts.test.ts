import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

const repo = path.resolve("..");
const hasSh = spawnSync("sh", ["-c", "exit 0"]).status === 0;

type Fixture = { temp: string; root: string; bin: string };

async function writeExecutable(file: string, lines: string[]) {
  await writeFile(file, lines.join("\n") + "\n", "utf8");
  await chmod(file, 0o755);
}

async function makeFixture(): Promise<Fixture> {
  const temp = await mkdtemp(path.join(tmpdir(), "egg-backup-scripts-"));
  const root = path.join(temp, "repo");
  const bin = path.join(root, "test-bin");
  await mkdir(path.join(root, "deploy"), { recursive: true });
  await mkdir(path.join(root, "web", "scripts"), { recursive: true });
  await mkdir(path.join(root, "data"), { recursive: true });
  await mkdir(path.join(root, "backups"), { recursive: true });
  await mkdir(bin, { recursive: true });
  await copyFile(path.join(repo, "deploy", "backup.sh"), path.join(root, "deploy", "backup.sh"));
  const restoreScript = path.join(repo, "deploy", "restore.sh");
  if (existsSync(restoreScript)) await copyFile(restoreScript, path.join(root, "deploy", "restore.sh"));
  await copyFile(path.join(repo, "web", "scripts", "verify-backup.mjs"), path.join(root, "web", "scripts", "verify-backup.mjs"));
  await writeFile(path.join(root, "data", "egg.db"), "current database", "utf8");

  await writeExecutable(path.join(bin, "sqlite3"), [
    "#!/bin/sh",
    "set -e",
    "last=",
    "for arg do last=$arg; done",
    "target=$(printf '%s' \"$last\" | sed \"s/^\\.backup '//;s/'$//\")",
    "cp \"$FAKE_SQLITE_SOURCE\" \"$target\"",
  ]);
  await writeExecutable(path.join(bin, "docker"), [
    "#!/bin/sh",
    "set -e",
    "[ \"$1\" = compose ] || exit 92",
    // Inside the container the copy is readable; on the host it is not there to be opened.
    "if [ \"$2\" = exec ]; then",
    "  case \"$5\" in",
    "    cat) [ -z \"$FAKE_COPY_STATUS\" ] || exit \"$FAKE_COPY_STATUS\"; printf 'container copy' ;;",
    "  esac",
    "  exit 0",
    "fi",
    "[ \"$2\" = ps ] && [ \"$3\" = -q ] || exit 92",
    "case \"$4\" in app) id=$FAKE_APP_ID ;; worker) id=$FAKE_WORKER_ID ;; *) exit 92 ;; esac",
    "if [ -n \"$id\" ]; then printf '%s\\n' \"$id\"; fi",
  ]);
  await writeExecutable(path.join(bin, "flock"), ["#!/bin/sh", "exit 0"]);
  return { temp, root, bin };
}

async function withFixture(run: (fixture: Fixture) => Promise<void>) {
  const fixture = await makeFixture();
  try {
    await run(fixture);
  } finally {
    await rm(fixture.temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function shellEnv(fixture: Fixture, overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    "EGG_DB", "EGG_DATA_DIR", "EGG_CONTAINER_DB", "EGG_DATA_MOUNT", "DATABASE_URL", "EGG_SKIP_IF_MISSING",
    "BACKUP_DIR", "BACKUP_KEEP", "BACKUP_REMOTE_HOOK", "BACKUP_RCLONE_REMOTE", "BACKUP_VERIFY",
    "FAKE_APP_ID", "FAKE_WORKER_ID", "FAKE_COPY_STATUS", "FAKE_SQLITE_SOURCE", "HOOK_RECORD", "NODE_RECORD", "RCLONE_RECORD", "FAKE_NODE_STATUS",
    "BACKUP_S3_ENDPOINT", "BACKUP_S3_BUCKET", "BACKUP_S3_REGION", "BACKUP_S3_ACCESS_KEY_ID",
    "BACKUP_S3_SECRET_ACCESS_KEY", "BACKUP_S3_PREFIX", "BACKUP_S3_ALLOW_HTTP",
  ]) delete env[key];
  return {
    ...env,
    PATH: fixture.bin + path.delimiter + (process.env.PATH ?? ""),
    EGG_DB: "data/egg.db",
    BACKUP_DIR: "backups",
    FAKE_SQLITE_SOURCE: "data/egg.db",
    ...overrides,
  };
}

function runScript(fixture: Fixture, script: string, args: string[], overrides: Record<string, string> = {}) {
  return spawnSync("sh", [script, ...args], {
    cwd: fixture.root,
    encoding: "utf8",
    env: shellEnv(fixture, overrides),
  });
}

async function writeGzipBackup(fixture: Fixture, contents = "restored database") {
  const file = path.join(fixture.root, "backups", "restore-point.db.gz");
  await writeFile(file, gzipSync(Buffer.from(contents, "utf8")));
  return "backups/restore-point.db.gz";
}

async function onlyBackup(fixture: Fixture) {
  const files = (await readdir(path.join(fixture.root, "backups"))).filter((name) => /^egg-.*\.db\.gz$/.test(name));
  expect(files).toHaveLength(1);
  return path.join(fixture.root, "backups", files[0]);
}

describe("self-hosting backup and restore scripts", () => {
  it.skipIf(!hasSh)("passes the saved backup path to an executable remote hook", async () => {
    await withFixture(async (fixture) => {
      await writeExecutable(path.join(fixture.root, "deploy", "record-hook.sh"), [
        "#!/bin/sh",
        "set -eu",
        "printf '%s\\n' \"$1\" > \"$HOOK_RECORD\"",
      ]);

      const result = runScript(fixture, "deploy/backup.sh", [], {
        BACKUP_REMOTE_HOOK: "deploy/record-hook.sh",
        BACKUP_VERIFY: "1",
        HOOK_RECORD: "hook-argument.txt",
      });

      expect(result.status, result.stderr).toBe(0);
      const backup = await onlyBackup(fixture);
      const argument = (await readFile(path.join(fixture.root, "hook-argument.txt"), "utf8")).trim();
      expect(path.basename(argument)).toBe(path.basename(backup));
      expect(argument.startsWith("/") || path.isAbsolute(argument)).toBe(true);
      expect(gunzipSync(await readFile(backup)).toString("utf8")).toBe("current database");
      expect(result.stdout).toContain("Skipping backup verification");
    });
  });

  it.skipIf(!hasSh)("keeps the local backup and propagates a failing remote hook status", async () => {
    await withFixture(async (fixture) => {
      await writeExecutable(path.join(fixture.root, "deploy", "fail-hook.sh"), ["#!/bin/sh", "exit 23"]);

      const result = runScript(fixture, "deploy/backup.sh", [], {
        BACKUP_REMOTE_HOOK: "deploy/fail-hook.sh",
      });

      expect(result.status).toBe(23);
      expect(result.stderr).toContain("local backup kept");
      const backup = await onlyBackup(fixture);
      expect(gunzipSync(await readFile(backup)).toString("utf8")).toBe("current database");
    });
  });

  it.skipIf(!hasSh)("uses rclone copyto for BACKUP_RCLONE_REMOTE", async () => {
    await withFixture(async (fixture) => {
      await writeExecutable(path.join(fixture.bin, "rclone"), [
        "#!/bin/sh",
        "set -eu",
        "printf '%s\\n' \"$1\" \"$2\" \"$3\" > \"$RCLONE_RECORD\"",
      ]);

      const result = runScript(fixture, "deploy/backup.sh", [], {
        BACKUP_RCLONE_REMOTE: "b2:egg-backups",
        RCLONE_RECORD: "rclone-arguments.txt",
      });

      expect(result.status, result.stderr).toBe(0);
      const backup = await onlyBackup(fixture);
      const args = (await readFile(path.join(fixture.root, "rclone-arguments.txt"), "utf8")).trim().split(/\r?\n/);
      expect(args[0]).toBe("copyto");
      expect(path.basename(args[1])).toBe(path.basename(backup));
      expect(args[2]).toBe("b2:egg-backups/" + path.basename(backup));
    });
  });

  it.skipIf(!hasSh)("copies to S3 from the settings in .env, beside the hook, without keys on a command line", async () => {
    await withFixture(async (fixture) => {
      await writeFile(path.join(fixture.root, ".env"), "BACKUP_S3_BUCKET=backups\nBACKUP_S3_SECRET_ACCESS_KEY=very-secret-value\n", "utf8");
      // Stands in for Node: answers the version question, then records how the upload was started.
      await writeExecutable(path.join(fixture.bin, "node"), [
        "#!/bin/sh",
        "[ \"$1\" = -e ] && exit 0",
        "printf '%s\\n' \"$*\" > \"$NODE_RECORD\"",
        "exit \"${FAKE_NODE_STATUS:-0}\"",
      ]);
      await writeExecutable(path.join(fixture.root, "deploy", "record-hook.sh"), [
        "#!/bin/sh",
        "printf '%s\\n' \"$1\" > \"$HOOK_RECORD\"",
      ]);
      const settings = { NODE_RECORD: "node-arguments.txt", BACKUP_REMOTE_HOOK: "deploy/record-hook.sh", HOOK_RECORD: "hook-argument.txt" };

      const result = runScript(fixture, "deploy/backup.sh", [], settings);
      expect(result.status, result.stderr).toBe(0);
      const backup = await onlyBackup(fixture);
      const call = (await readFile(path.join(fixture.root, "node-arguments.txt"), "utf8")).trim();
      expect(call).toContain("web/scripts/backup-s3.mjs put ");
      expect(call.endsWith(path.basename(backup))).toBe(true);
      expect(call).not.toContain("very-secret-value");

      await rm(path.join(fixture.root, "hook-argument.txt"));
      const failed = runScript(fixture, "deploy/backup.sh", [], { ...settings, FAKE_NODE_STATUS: "7", BACKUP_KEEP: "1" });
      expect(failed.status).toBe(7);
      expect(failed.stderr).toContain("S3 copy failed (exit 7); local backup kept at");
      // The hook still ran, and nothing was pruned.
      expect(existsSync(path.join(fixture.root, "hook-argument.txt"))).toBe(true);
      expect((await readdir(path.join(fixture.root, "backups"))).filter((name) => name.endsWith(".db.gz"))).toHaveLength(2);
    });
  });

  it.skipIf(!hasSh)("prints restore steps in a dry run without changing the database", async () => {
    await withFixture(async (fixture) => {
      const backup = await writeGzipBackup(fixture);

      const result = runScript(fixture, "deploy/restore.sh", [backup, "--dry-run", "--yes", "--skip-verify"]);

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Dry run");
      expect(result.stdout).toContain("docker compose up -d");
      expect(result.stdout).toContain("/login");
      expect(await readFile(path.join(fixture.root, "data", "egg.db"), "utf8")).toBe("current database");
      expect((await readdir(path.join(fixture.root, "data"))).some((name) => name.includes("before-restore"))).toBe(false);
    });
  });

  it.skipIf(!hasSh)("restores gzip contents, preserves the old database, and removes stale SQLite sidecars", async () => {
    await withFixture(async (fixture) => {
      const backup = await writeGzipBackup(fixture, "replacement database");
      await writeFile(path.join(fixture.root, "data", "egg.db-wal"), "stale wal");
      await writeFile(path.join(fixture.root, "data", "egg.db-shm"), "stale shm");

      const result = runScript(fixture, "deploy/restore.sh", [backup, "--yes", "--skip-verify"]);

      expect(result.status, result.stderr).toBe(0);
      expect(await readFile(path.join(fixture.root, "data", "egg.db"), "utf8")).toBe("replacement database");
      expect(await readFile(path.join(fixture.root, "data", "egg.db-wal")).catch(() => null)).toBeNull();
      expect(await readFile(path.join(fixture.root, "data", "egg.db-shm")).catch(() => null)).toBeNull();
      const preserved = (await readdir(path.join(fixture.root, "data"))).filter((name) => name.startsWith("egg.db.before-restore-"));
      expect(preserved).toHaveLength(3);
      const savedDb = preserved.find((name) => !name.endsWith("-wal") && !name.endsWith("-shm"));
      expect(await readFile(path.join(fixture.root, "data", savedDb!), "utf8")).toBe("current database");
      expect(await readFile(path.join(fixture.root, "data", savedDb! + "-wal"), "utf8")).toBe("stale wal");
      expect(await readFile(path.join(fixture.root, "data", savedDb! + "-shm"), "utf8")).toBe("stale shm");
      expect(result.stdout).toContain("/login");
    });
  });

  it.skipIf(!hasSh)("requires successful verification unless --skip-verify is given", async () => {
    await withFixture(async (fixture) => {
      const backup = await writeGzipBackup(fixture);
      await writeExecutable(path.join(fixture.bin, "node"), [
        "#!/bin/sh",
        "printf '%s\\n' \"$*\" > \"$NODE_RECORD\"",
        "exit 41",
      ]);

      const rejected = runScript(fixture, "deploy/restore.sh", [backup], {
        NODE_RECORD: "../node-called.txt",
      });
      expect(rejected.status).toBe(41);
      expect(rejected.stderr).toContain("verification failed");
      expect(await readFile(path.join(fixture.root, "node-called.txt"), "utf8")).toContain("verify-backup.mjs");
      expect(await readFile(path.join(fixture.root, "data", "egg.db"), "utf8")).toBe("current database");

      const skipped = runScript(fixture, "deploy/restore.sh", [backup, "--yes", "--skip-verify"]);
      expect(skipped.status, skipped.stderr).toBe(0);
      expect(await readFile(path.join(fixture.root, "data", "egg.db"), "utf8")).toBe("restored database");
    });
  });

  it.skipIf(!hasSh)("keeps a leftover rollback journal away from the restored database", async () => {
    await withFixture(async (fixture) => {
      const backup = await writeGzipBackup(fixture);
      await writeFile(path.join(fixture.root, "data", "egg.db-journal"), "hot journal");

      const result = runScript(fixture, "deploy/restore.sh", [backup, "--yes", "--skip-verify"]);

      expect(result.status, result.stderr).toBe(0);
      const files = await readdir(path.join(fixture.root, "data"));
      expect(files).not.toContain("egg.db-journal");
      const saved = files.find((name) => name.startsWith("egg.db.before-restore-") && name.endsWith("-journal"));
      expect(await readFile(path.join(fixture.root, "data", saved!), "utf8")).toBe("hot journal");
    });
  });

  it.skipIf(!hasSh)("tells an operator who is not uid 1000 to give the database back to Egg", async () => {
    await withFixture(async (fixture) => {
      const backup = await writeGzipBackup(fixture);
      await writeExecutable(path.join(fixture.bin, "id"), ["#!/bin/sh", "echo 1001"]);

      const result = runScript(fixture, "deploy/restore.sh", [backup, "--yes", "--skip-verify"]);

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/sudo chown 1000:1000 ".*egg\.db"/);
    });
  });

  it.skipIf(!hasSh)("refuses to restore while the worker container is running", async () => {
    await withFixture(async (fixture) => {
      const backup = await writeGzipBackup(fixture);

      const result = runScript(fixture, "deploy/restore.sh", [backup, "--yes", "--skip-verify"], {
        FAKE_WORKER_ID: "running-worker",
      });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("worker container is running");
      expect(await readFile(path.join(fixture.root, "data", "egg.db"), "utf8")).toBe("current database");
    });
  });

  it.skipIf(!hasSh)("takes the copy out through the container, and fails when that fails", async () => {
    await withFixture(async (fixture) => {
      await writeFile(path.join(fixture.root, "compose.yaml"), "services: {}\n", "utf8");
      const inContainer = { FAKE_APP_ID: "app", EGG_CONTAINER_DB: "/data/egg.db" };

      const result = runScript(fixture, "deploy/backup.sh", [], inContainer);
      expect(result.status, result.stderr).toBe(0);
      expect(gunzipSync(await readFile(await onlyBackup(fixture))).toString("utf8")).toBe("container copy");

      const failed = runScript(fixture, "deploy/backup.sh", [], { ...inContainer, FAKE_COPY_STATUS: "1" });
      expect(failed.status).not.toBe(0);
      expect(failed.stderr).toContain("Could not copy the backup out of the app container");
      await onlyBackup(fixture);
    });
  });

  it.skipIf(!hasSh)("refuses to restore while the app container is running", async () => {
    await withFixture(async (fixture) => {
      const backup = await writeGzipBackup(fixture);

      const result = runScript(fixture, "deploy/restore.sh", [backup, "--yes", "--skip-verify"], {
        FAKE_APP_ID: "running-container",
      });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("app container is running");
      expect(await readFile(path.join(fixture.root, "data", "egg.db"), "utf8")).toBe("current database");
    });
  });
});
