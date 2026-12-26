import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BUSY_EXIT,
  NOT_RUNNING_EXIT,
  VOLUME_EXISTS_EXIT,
  connectionUrl,
  databaseBackupScript,
  databaseBackupsScript,
  databaseCompose,
  databaseRemoveScript,
  databaseRestoreScript,
  databaseScheduleScript,
  databaseSecretFile,
  databaseSetupScript,
  databaseStack,
  databaseStopScript,
  parseBackupListing,
  type DatabaseTarget,
} from "@/server/deploy/database-scripts";

const PASSWORD = "Q2hhbmdlTWVQbGVhc2UtXzEyMzQ1Njc4OTA";
const pg: DatabaseTarget = { id: "db_1", name: "shop-db", engine: "postgres", version: "17", hostPort: 15432, backupKeep: 7, scope: "a1b2c3d4", home: "/home/nest" };
const redis: DatabaseTarget = { ...pg, id: "db_2", name: "shop-redis", engine: "redis", version: "7.4", hostPort: 16379 };

const BASH = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";

function bashSyntax(script: string) {
  return spawnSync(BASH, ["-n", "-c", script], { encoding: "utf8" });
}

/** Run a script with shell functions standing in for the server's commands, so nothing real is touched. */
function bashRun(stubs: string, script: string) {
  return spawnSync(BASH, ["-c", `${stubs}\n${script}`], { encoding: "utf8" });
}

describe("database compose file", () => {
  it("publishes the port on 127.0.0.1 only and keeps the password out of it", () => {
    for (const t of [pg, redis]) {
      const compose = JSON.parse(databaseCompose(t));
      const service = compose.services.db;
      expect(compose.name).toBe(`eggdb-${t.name}-a1b2c3d4`);
      expect(service.container_name).toBe(compose.name);
      expect(service.ports).toEqual([`127.0.0.1:${t.hostPort}:${t.engine === "postgres" ? 5432 : 6379}`]);
      expect(service.restart).toBe("unless-stopped");
      expect(service.image).toBe(t.engine === "postgres" ? "postgres:17-alpine" : "redis:7.4-alpine");
      expect(service.volumes[0]).toMatch(/^data:/);
      expect(databaseCompose(t)).not.toContain("0.0.0.0");
    }
    // The password lives in the secret file, never in the Compose file.
    expect(JSON.parse(databaseCompose(pg)).services.db.env_file).toEqual(["db.env"]);
    expect(JSON.parse(databaseCompose(redis)).services.db.command).toEqual(["redis-server", "/usr/local/etc/redis/redis.conf"]);
  });

  it("refuses names and ports that could escape their place", () => {
    expect(() => databaseStack("Bad Name", "a1b2c3d4")).toThrow();
    expect(() => databaseStack("x;rm", "a1b2c3d4")).toThrow();
    expect(() => databaseCompose({ ...pg, hostPort: 80 })).toThrow();
  });
});

describe("database secrets and URLs", () => {
  it("writes the password only into the secret file, with a strict mode for Postgres", () => {
    expect(databaseSecretFile("postgres", PASSWORD)).toEqual({
      file: "db.env",
      mode: "600",
      content: `POSTGRES_USER=egg\nPOSTGRES_DB=app\nPOSTGRES_PASSWORD=${PASSWORD}\n`,
    });
    const conf = databaseSecretFile("redis", PASSWORD);
    expect(conf.file).toBe("redis.conf");
    expect(conf.content).toContain(`requirepass ${PASSWORD}\n`);
    expect(() => databaseSecretFile("postgres", "has space and $")).toThrow();
  });

  it("builds connection URLs for the network name and for loopback", () => {
    expect(connectionUrl("postgres", PASSWORD, "eggdb-shop-db-a1b2c3d4", 5432)).toBe(`postgres://egg:${PASSWORD}@eggdb-shop-db-a1b2c3d4:5432/app`);
    expect(connectionUrl("redis", PASSWORD, "127.0.0.1", 16379)).toBe(`redis://default:${PASSWORD}@127.0.0.1:16379/0`);
  });
});

describe("database scripts", () => {
  it("dumps, reads the dump back, and keeps the newest", () => {
    const script = databaseBackupScript({ ...pg, backupKeep: 3 });
    expect(script).toContain("pg_dump -U egg -d app --format=custom");
    expect(script).toContain("pg_restore --list");
    expect(script).toContain("tail -n +4");
    expect(script).toContain('"--no-prune"');
    expect(script).toContain(`exit ${BUSY_EXIT}`);
    expect(script).toContain(`exit ${NOT_RUNNING_EXIT}`);
    const redisScript = databaseBackupScript(redis);
    expect(redisScript).toContain("redis-cli --rdb");
    expect(redisScript).toContain("redis-check-rdb");
    // The password is read inside the container, never written into the script.
    expect(redisScript).not.toContain(PASSWORD);
  });

  it("dumps the current data before a restore, and restores Postgres in one transaction", () => {
    const script = databaseRestoreScript(pg);
    expect(script.indexOf("EGG_DB_LOCKED=1 bash")).toBeLessThan(script.indexOf("pg_restore -U egg"));
    expect(script).toContain("--single-transaction --exit-on-error");
    expect(script).toContain("backup.sh\" --no-prune");
    expect(databaseRestoreScript(redis)).toContain('docker cp "backups/$file" "$c:/data/dump.rdb"');
  });

  it("refuses to adopt a data volume left behind, but only for a new database", () => {
    const fresh = databaseSetupScript(pg, PASSWORD, { up: true, fresh: true });
    expect(fresh).toContain("docker volume inspect 'eggdb-shop-db-a1b2c3d4_data'");
    expect(fresh).toContain(`exit ${VOLUME_EXISTS_EXIT}`);
    expect(fresh).toContain("up -d --quiet-pull");
    const start = databaseSetupScript(pg, PASSWORD, { up: true, fresh: false });
    expect(start).not.toContain(`exit ${VOLUME_EXISTS_EXIT}`);
    // The secret travels base64-encoded, never as plain text on the command line.
    expect(start).not.toContain(PASSWORD);
    expect(databaseSetupScript(pg, PASSWORD, { up: false, fresh: false })).not.toContain("compose -p");
  });

  it("schedules a daily dump with a timer it owns, and removes only its own units", () => {
    const on = databaseScheduleScript(pg, "/etc/systemd/system", 3);
    const decoded = [...on.matchAll(/put '[^']+' 644 '([^']+)'/g)].map((m) => Buffer.from(m[1], "base64").toString("utf8"));
    expect(decoded.join("\n")).toContain("OnCalendar=*-*-* 03:00:00 UTC");
    expect(decoded.every((unit) => unit.startsWith("# egg-managed database=db_1\n"))).toBe(true);
    expect(on).toContain("systemctl enable --now 'eggdb-shop-db-a1b2c3d4-backup.timer'");
    const off = databaseScheduleScript(pg, "/etc/systemd/system", null);
    expect(off).toContain("grep -qxF '# egg-managed database=db_1'");
    expect(off).toContain("rm -f '/etc/systemd/system/eggdb-shop-db-a1b2c3d4-backup.service'");
    expect(() => databaseScheduleScript(pg, "/etc/systemd/system", 24)).toThrow();
  });

  it("keeps the data volume and the dumps unless deleting data was asked for", () => {
    const keep = databaseRemoveScript(pg, "/etc/systemd/system", false);
    expect(keep).not.toContain("docker volume rm");
    expect(keep).not.toContain("rm -rf");
    expect(keep).toContain("Kept the data volume eggdb-shop-db-a1b2c3d4_data");
    const wipe = databaseRemoveScript(pg, "/etc/systemd/system", true);
    expect(wipe).toContain("docker volume rm 'eggdb-shop-db-a1b2c3d4_data'");
    expect(wipe).toContain("rm -rf -- '/home/nest/.egg/.databases/shop-db'");
  });

  /** `daemon` down fails every call; `stuck` is the one thing whose removal does nothing. */
  const fakeDocker = (daemon: "up" | "down", stuck: "container" | "volume" | "none" = "none") =>
    `systemctl() { return 0; }\n` +
    `rm() { echo "RM $*"; }\n` +
    `docker() {\n` +
    (daemon === "down" ? `  return 1\n` : "") +
    `  case "$1 $2" in\n` +
    (stuck === "container" ? `    "ps -aq") echo 0123abcd ;;\n` : "") +
    (stuck === "volume" ? `    "volume ls") echo eggdb-shop-db-a1b2c3d4_data ;;\n` : "") +
    `    "volume inspect"|"container inspect") return 1 ;;\n` +
    `  esac\n` +
    `  return 0\n` +
    `}`;

  it("deletes nothing when Docker does not answer", () => {
    for (const deleteData of [true, false]) {
      const result = bashRun(fakeDocker("down"), databaseRemoveScript(pg, "/nowhere", deleteData));
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Docker did not answer");
      expect(result.stdout).not.toContain("RM ");
      expect(result.stdout).not.toContain("Kept the data volume");
    }
  });

  it("keeps the folder and reports failure while the container or volume is still there", () => {
    for (const stuck of ["container", "volume"] as const) {
      const result = bashRun(fakeDocker("up", stuck), databaseRemoveScript(pg, "/nowhere", true));
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`${stuck} could not be removed`);
      expect(result.stdout).not.toContain("RM -rf");
    }
    const gone = bashRun(fakeDocker("up"), databaseRemoveScript(pg, "/nowhere", true));
    expect(gone.status).toBe(0);
    expect(gone.stdout).toContain("RM -rf -- /home/nest/.egg/.databases/shop-db");
  });

  it("starts Redis again when the restore fails after stopping it", () => {
    const root = mkdtempSync(path.join(tmpdir(), "egg-redis-")).replace(/\\/g, "/");
    try {
      const dir = `${root}/.egg/.databases/shop-redis`;
      mkdirSync(`${dir}/backups`, { recursive: true });
      writeFileSync(`${dir}/backups/redis-20261224-030000.rdb`, "x");
      writeFileSync(`${dir}/backup.sh`, "echo redis-20261225-101500.rdb\n");
      const result = bashRun(
        `docker() {\n  case "$1" in\n    inspect) echo true ;;\n    cp) return 1 ;;\n    stop|start) echo "$1" >> '${root}/calls' ;;\n  esac\n}\nset -- redis-20261224-030000.rdb`,
        databaseRestoreScript({ ...redis, home: root }),
      );
      expect(result.status).not.toBe(0);
      expect(result.stdout).not.toContain("Restored");
      expect(readFileSync(`${root}/calls`, "utf8")).toBe("stop\nstart\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails a Redis restore that leaves the server unhealthy", () => {
    const root = mkdtempSync(path.join(tmpdir(), "egg-redis-")).replace(/\\/g, "/");
    try {
      const dir = `${root}/.egg/.databases/shop-redis`;
      mkdirSync(`${dir}/backups`, { recursive: true });
      writeFileSync(`${dir}/backups/redis-20261224-030000.rdb`, "x");
      writeFileSync(`${dir}/backup.sh`, "echo redis-20261225-101500.rdb\n");
      const restore = (health: string) => bashRun(
        // Three health checks, not the script's 600: each one forks a subshell, which takes tens of
        // milliseconds in Git Bash, so the unhealthy run alone came to about 20 seconds.
        `seq() { echo 1 2 3; }\nsleep() { :; }\ndocker() {\n  case "$*" in\n    *State.Running*) echo true ;;\n    *State.Health*) echo ${health} ;;\n  esac\n}\nset -- redis-20261224-030000.rdb`,
        databaseRestoreScript({ ...redis, home: root }),
      );

      const bad = restore("unhealthy");
      expect(bad.status).not.toBe(0);
      expect(bad.stdout).not.toContain("Restored");
      expect(bad.stderr).toContain("redis-20261225-101500.rdb");
      const good = restore("healthy");
      expect(good.stderr).toBe("");
      expect(good.stdout).toContain("Restored redis-20261224-030000.rdb");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("generates scripts bash can parse", () => {
    const scripts = [pg, redis].flatMap((t) => [
      databaseSetupScript(t, PASSWORD, { up: true, fresh: true }),
      databaseBackupScript(t),
      databaseRestoreScript(t),
      databaseStopScript(t),
      databaseScheduleScript(t, "/etc/systemd/system", 3),
      databaseRemoveScript(t, "/etc/systemd/system", true),
      databaseBackupsScript(t),
    ]);
    for (const script of scripts) {
      const result = bashSyntax(script);
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
    }
  });
});

describe("parseBackupListing", () => {
  it("reads the state, the last result and the dumps, newest first, ignoring anything else", () => {
    const listing = parseBackupListing([
      "state running",
      "last 2026-12-24T03:02:11Z ok postgres-20261224-030211.dump",
      "file postgres-20261223-030000.dump 2048 1798002000",
      "file postgres-20261224-030211.dump 4096 1798088531",
      "file ../../etc/passwd 1 1",
      "file notes.txt 10 1798088531",
    ].join("\n"));
    expect(listing.containerState).toBe("running");
    expect(listing.last).toEqual({ at: "2026-12-24T03:02:11Z", result: "ok", message: "postgres-20261224-030211.dump" });
    expect(listing.backups.map((b) => b.file)).toEqual(["postgres-20261224-030211.dump", "postgres-20261223-030000.dump"]);
    expect(listing.backups[0].sizeBytes).toBe(4096);
  });

  it("reads an empty folder as no dumps", () => {
    expect(parseBackupListing("state missing\n")).toEqual({ containerState: "missing", last: null, backups: [] });
  });
});
