import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPgDumpArgs, runDatabaseBackup, runScheduledDatabaseBackups, type BackupDependencies } from "@/server/db-backup";
import { HttpError } from "@/server/http";
import { startFakeS3, type FakeS3 } from "@/server/test/fake-s3";
import { uploadFile } from "../../scripts/s3-lib.mjs";

let fake: FakeS3;

beforeAll(async () => {
  fake = await startFakeS3();
});

afterAll(async () => {
  await fake.close();
});

beforeEach(() => {
  fake.objects.clear();
  fake.refuse = null;
});

/** A pg_dump that writes `content` to the file it is given, or exits with `code`. */
function pgDump(content: string, code = 0): BackupDependencies["spawn"] {
  return (command, args, options) => {
    expect(command).toBe("pg_dump");
    expect(options.shell).toBe(false);
    // Neither the connection string nor the storage keys reach pg_dump.
    expect(args.join(" ")).not.toContain("secret");
    expect(Object.keys(options.env).some((k) => k.startsWith("BACKUP_S3"))).toBe(false);
    expect(options.env.PGPASSWORD).toBe("secret");
    const file = args.find((a) => a.startsWith("--file="))!.slice("--file=".length);
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
    setImmediate(() => {
      if (code === 0) writeFileSync(file, content);
      else child.stderr.write("connection refused");
      child.stderr.end();
      child.emit("close", code);
    });
    return child as never;
  };
}

/** A process environment for the backup, with only the given settings. */
const envWith = (extra: Record<string, string> = {}) => ({ NODE_ENV: "test", ...extra }) as NodeJS.ProcessEnv;

const deps = (spawn: BackupDependencies["spawn"]): BackupDependencies => ({ now: () => new Date("2026-11-24T01:02:03Z"), spawn, upload: uploadFile });

describe("database backups", () => {
  it("passes database URLs as a pg_dump argument, never through a shell", () => {
    const url = "postgres://user:p%40ss@db.example:5432/my-db?sslmode=require";
    expect(buildPgDumpArgs(url)).toEqual(["--format=custom", "--no-owner", "--no-acl"]);
  });

  it("dumps with pg_dump and stores a signed copy and its metadata in Egg's backup storage, with no cloud CLI", async () => {
    const result = await runDatabaseBackup(
      { projectId: "proj-1", databaseUrl: "postgres://user:secret@db:5432/app", env: envWith(fake.env()) },
      deps(pgDump("dump-data")),
    );

    expect(result).toMatchObject({ projectId: "proj-1", status: "completed", sizeBytes: 9 });
    expect(result.objectKey).toMatch(/^egg\/projects\/proj-1\/2026-11-24T01-02-03-000Z-.+\.dump$/);
    // The fake store only keeps a request whose signature checks out.
    expect(fake.objects.get(`backups/${result.objectKey}`)?.toString()).toBe("dump-data");
    const metadata = fake.objects.get(`backups/${result.objectKey}.json`)!.toString();
    expect(metadata).not.toContain("secret");
    expect(JSON.parse(metadata)).toMatchObject({ projectId: "proj-1", sizeBytes: 9 });
  });

  it("says when storage is not set up, before running pg_dump", async () => {
    const spawn = vi.fn();
    const err = await runDatabaseBackup({ projectId: "p", databaseUrl: "postgres://user:secret@db/app", env: envWith() }, deps(spawn as never)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).code).toBe("storage_missing");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("reports pg_dump's own words, and a refused upload without the keys", async () => {
    const env = envWith(fake.env());
    await expect(runDatabaseBackup({ projectId: "p", databaseUrl: "postgres://user:secret@db/app", env }, deps(pgDump("", 1)))).rejects.toThrow(/pg_dump failed: connection refused/);
    fake.refuse = { status: 403, code: "AccessDenied" };
    const err = await runDatabaseBackup({ projectId: "p", databaseUrl: "postgres://user:secret@db/app", env }, deps(pgDump("x"))).then(() => new Error("no error"), (e: Error) => e);
    expect(err.message).toContain("AccessDenied");
    expect(err.message).not.toContain(fake.env().BACKUP_S3_ACCESS_KEY_ID);
  });

  it("gives up on a database that never answers, and stops pg_dump", async () => {
    const kill = vi.fn();
    let pgEnv = envWith();
    const hangs: BackupDependencies["spawn"] = (_command, _args, options) => {
      pgEnv = options.env;
      return Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill }) as never;
    };
    const run = runDatabaseBackup(
      { projectId: "p", databaseUrl: "postgres://user:secret@db/app", env: envWith(fake.env()) },
      { ...deps(hangs), dumpTimeoutMs: 50 },
    );
    await expect(run).rejects.toThrow(/did not finish/);
    expect(kill).toHaveBeenCalledWith("SIGKILL");
    expect(pgEnv.PGCONNECT_TIMEOUT).toBe("30");
  }, 5_000);

  it("rejects non-Postgres URLs before spawning a process", async () => {
    const spawn = vi.fn();
    await expect(runDatabaseBackup({ projectId: "p", databaseUrl: "mysql://db/app", env: envWith(fake.env()) }, deps(spawn as never))).rejects.toThrow(/PostgreSQL/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does nothing on a schedule when no storage is set up", async () => {
    expect(await runScheduledDatabaseBackups(envWith())).toEqual([]);
  });
});
