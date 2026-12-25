import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createClient } from "@libsql/client";
import { createGunzip } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { config, resetConfigForTests } from "@/server/config";
import { newId } from "@/server/crypto";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";
import { backupStatus, lastBackups, offsiteStatus, runBackupNow, runScheduledBackupIfDue } from "@/server/backups";
import { listBackups } from "@/server/backup-check";
import { S3_ENV_NAMES } from "../../scripts/s3-lib.mjs";
import { FAKE_S3_KEYS, startFakeS3, type FakeS3 } from "@/server/test/fake-s3";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn() };
});

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let root: string;
let backupDir: string;
let sequence = 0;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "egg-backup-test-"));
  vi.stubEnv("BACKUP_SCHEDULE_HOURS", "1");
  vi.stubEnv("BACKUP_KEEP", "14");
  vi.stubEnv("BACKUP_REMOTE_HOOK", "");
  vi.stubEnv("BACKUP_DIR", path.join(root, "initial"));
  ctx = await useFreshDb();
  await ctx.db.insert(schema.users).values({
    id: newId(),
    hackClubId: "backup-test-user",
    name: "Backup Test",
    createdAt: new Date(),
  });
});

afterAll(async () => {
  await ctx.cleanup();
  await rm(root, { recursive: true, force: true, maxRetries: 100, retryDelay: 100 }).catch(() => {});
  vi.unstubAllEnvs();
  resetConfigForTests();
});

beforeEach(async () => {
  sequence++;
  backupDir = path.join(root, `run-${sequence}`);
  vi.stubEnv("BACKUP_SCHEDULE_HOURS", "1");
  vi.stubEnv("BACKUP_KEEP", "14");
  vi.stubEnv("BACKUP_REMOTE_HOOK", "");
  vi.stubEnv("BACKUP_DIR", backupDir);
  // A developer's own settings must not send test databases anywhere.
  for (const name of S3_ENV_NAMES) vi.stubEnv(name, "");
  resetConfigForTests();
  vi.mocked(execFile).mockReset();
  await ctx.db.delete(schema.backupRuns);
  await ctx.db.delete(schema.auditLog);
});

function hookResult(error: Error | null) {
  vi.mocked(execFile).mockImplementation((function (...args: unknown[]) {
    const callback = args.at(-1);
    if (typeof callback === "function") queueMicrotask(() => callback(error, "", ""));
    return {} as ReturnType<typeof execFile>;
  }) as typeof execFile);
}

describe("scheduled database backups", () => {
  it("writes a valid gzip database copy and records its generated name and size", async () => {
    const run = await runBackupNow();
    expect(run).toMatchObject({ ok: true, remoteOk: true, error: null });
    expect(run?.file).toMatch(/^egg-\d{8}-\d{6}\.db\.gz$/);
    const compressed = path.join(backupDir, run!.file!);
    expect((await stat(compressed)).size).toBe(run?.bytes);

    const raw = path.join(root, "restored.db");
    await pipeline(createReadStream(compressed), createGunzip(), createWriteStream(raw));
    const copy = createClient({ url: `file:${raw.replace(/\\/g, "/")}` });
    try {
      const users = await copy.execute("SELECT name FROM users");
      expect(users.rows.map((row) => row.name)).toContain("Backup Test");
    } finally {
      copy.close();
      await rm(raw, { force: true, maxRetries: 100, retryDelay: 100 }).catch(() => {});
    }
  });

  it("defaults BACKUP_DIR to a backups folder beside the database file", async () => {
    vi.stubEnv("BACKUP_DIR", " ");
    resetConfigForTests();
    const databasePath = process.env.DATABASE_URL!.slice("file:".length).split("?")[0];
    const expectedDir = path.join(path.dirname(databasePath), "backups");

    const run = await runBackupNow();
    expect(run?.ok).toBe(true);
    expect((await stat(path.join(expectedDir, run!.file!))).isFile()).toBe(true);
  });

  it("prunes only the oldest files matching Egg's backup name", async () => {
    await mkdir(backupDir, { recursive: true });
    const old = [
      "egg-20200101-000000.db.gz",
      "egg-20260101-000000.db.gz",
      "egg-20260102-000000.db.gz",
    ];
    for (const name of old) await writeFile(path.join(backupDir, name), "old");
    await writeFile(path.join(backupDir, "manual.db.gz"), "keep");
    await writeFile(path.join(backupDir, "egg-20200102-000000.db.gz.bak"), "keep");
    await mkdir(path.join(backupDir, "egg-20190101-000000.db.gz"));
    vi.stubEnv("BACKUP_KEEP", "2");
    resetConfigForTests();
    expect(config().BACKUP_KEEP).toBe(2);

    const run = await runBackupNow();
    const entries = await readdir(backupDir);
    const matchingFiles = await Promise.all(entries
      .filter((name) => /^egg-\d{8}-\d{6}\.db\.gz$/.test(name))
      .map(async (name) => (await stat(path.join(backupDir, name)).then((info) => info.isFile()) ? name : null)));
    const matchingFileNames = matchingFiles.filter((name): name is string => name !== null);
    expect(run?.ok).toBe(true);
    expect(run?.error).toBeNull();
    expect(matchingFileNames).toHaveLength(2);
    expect(matchingFileNames).toContain("egg-20260102-000000.db.gz");
    expect(matchingFileNames).toContain(run?.file);
    expect(entries).toContain("manual.db.gz");
    expect(entries).toContain("egg-20200102-000000.db.gz.bak");
    expect(entries).toContain("egg-20190101-000000.db.gz");
  });

  it("records a local failure and resolves with a failed result", async () => {
    const notDirectory = path.join(root, "backup-dir-is-a-file");
    await writeFile(notDirectory, "x");
    vi.stubEnv("BACKUP_DIR", notDirectory);
    resetConfigForTests();

    await expect(runBackupNow()).resolves.toMatchObject({ ok: false, error: expect.any(String) });
    const rows = await lastBackups(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ok: false, file: expect.stringMatching(/^egg-\d{8}-\d{6}\.db\.gz$/) });
    expect(rows[0].error).not.toContain(root);
    expect(rows[0].finishedAt).toBeInstanceOf(Date);
  });

  it("reports due and overdue from the most recent successful run using the supplied clock", async () => {
    vi.stubEnv("BACKUP_SCHEDULE_HOURS", "3");
    resetConfigForTests();
    const now = new Date("2026-12-16T12:00:00.000Z");
    const lastOkAt = new Date(now.getTime() - 4 * 60 * 60_000);
    const lastFailureAt = new Date(now.getTime() - 30 * 60_000);
    await ctx.db.insert(schema.backupRuns).values([
      {
        id: "old-success",
        startedAt: lastOkAt,
        finishedAt: lastOkAt,
        ok: true,
        remoteOk: true,
        file: "egg-20261216-080000.db.gz",
        bytes: 42,
        error: null,
      },
      {
        id: "recent-remote-failure",
        startedAt: lastFailureAt,
        finishedAt: lastFailureAt,
        ok: false,
        remoteOk: false,
        file: "egg-20261216-113000.db.gz",
        bytes: 43,
        error: "Remote hook failed",
      },
    ]);

    await expect(backupStatus(now)).resolves.toMatchObject({
      enabled: true,
      intervalHours: 3,
      lastOkAt,
      lastFailureAt,
      ageHours: 4,
      overdue: true,
    });
    await expect(backupStatus(new Date(lastOkAt.getTime() + 3 * 60 * 60_000))).resolves.toMatchObject({ overdue: false });
  });

  it("runs on every interval, however long the last backup took", async () => {
    const hour = 60 * 60_000;
    const previous = async (startedAgoMs: number, tookMs: number) => {
      await ctx.db.delete(schema.backupRuns);
      const startedAt = new Date(Date.now() - startedAgoMs);
      await ctx.db.insert(schema.backupRuns).values({
        id: newId(), startedAt, finishedAt: new Date(startedAt.getTime() + tookMs), ok: true, remoteOk: true, file: null, bytes: 1, error: null,
      });
    };
    // Half way through the interval nothing is due.
    await previous(hour / 2, 1_000);
    await expect(runScheduledBackupIfDue()).resolves.toBeNull();
    // The timer's next tick lands one interval after the last run started, a little short by the clock.
    await previous(hour - 200, 5 * 60_000);
    await expect(runScheduledBackupIfDue()).resolves.toMatchObject({ ok: true });
  });

  it("keeps only the latest 100 run records", async () => {
    const startedAt = new Date("2026-12-01T00:00:00.000Z");
    await ctx.db.insert(schema.backupRuns).values(Array.from({ length: 101 }, (_, index) => ({
      id: `old-${index}`,
      startedAt: new Date(startedAt.getTime() + index * 1000),
      finishedAt: new Date(startedAt.getTime() + index * 1000),
      ok: true,
      remoteOk: true,
      file: null,
      bytes: 0,
      error: null,
    })));

    await expect(runBackupNow()).resolves.toMatchObject({ ok: true });
    expect((await ctx.db.select().from(schema.backupRuns))).toHaveLength(100);
  });

  it("calls the configured hook with the new file and keeps the local copy after hook failure", async () => {
    const hook = path.join(root, "backup-hook");
    vi.stubEnv("BACKUP_REMOTE_HOOK", hook);
    resetConfigForTests();
    const error = new Error(`hook failed at ${path.join(root, "private-path")}`);
    hookResult(error);

    const run = await runBackupNow();
    expect(run).toMatchObject({ ok: true, remoteOk: false, error: "Remote backup hook failed" });
    expect(execFile).toHaveBeenCalledWith(
      hook,
      [path.join(backupDir, run?.file ?? "")],
      expect.objectContaining({ timeout: 5 * 60_000 }),
      expect.any(Function),
    );
    expect(await stat(path.join(backupDir, run!.file!))).toBeTruthy();
    expect(run?.error).not.toContain(root);
  });

  it("keeps scheduled backups off by default", async () => {
    vi.stubEnv("BACKUP_SCHEDULE_HOURS", "");
    resetConfigForTests();
    await expect(backupStatus()).resolves.toMatchObject({
      enabled: false,
      intervalHours: null,
      lastOkAt: null,
      lastFailureAt: null,
      ageHours: null,
      overdue: false,
    });
    expect(await lastBackups(10)).toEqual([]);
  });
});

describe("copies to S3 storage", () => {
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
    for (const [name, value] of Object.entries(fake.env())) vi.stubEnv(name, value);
  });

  it("copies the new backup off the server and records when", async () => {
    const run = await runBackupNow();
    expect(run).toMatchObject({ ok: true, remoteOk: true, error: null });
    expect(fake.objects.get(`backups/egg/${run!.file}`)?.length).toBe(run!.bytes);

    const audits = await ctx.db.select().from(schema.auditLog);
    expect(audits.map((row) => row.action)).toContain("backup.upload");
    const [listed] = await listBackups(1);
    expect(listed.uploadedAt).toEqual(expect.any(String));
    await expect(offsiteStatus()).resolves.toMatchObject({
      configured: true,
      problem: null,
      target: `${new URL(fake.url).host}/backups/egg`,
      lastUploadFile: run!.file,
    });
    await expect(backupStatus()).resolves.toMatchObject({ remoteFailed: false });
  });

  it("keeps the local copy and a reason without keys when the store refuses it", async () => {
    fake.refuse = { status: 403, code: "AccessDenied" };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const run = await runBackupNow();
      expect(run).toMatchObject({ ok: true, remoteOk: false, error: "S3 upload failed: S3 answered HTTP 403 (AccessDenied)" });
      expect((await stat(path.join(backupDir, run!.file!))).isFile()).toBe(true);
      const [listed] = await listBackups(1);
      expect(listed.uploadedAt).toBeNull();
      await expect(backupStatus()).resolves.toMatchObject({ remoteFailed: true });
      const recorded = JSON.stringify([await ctx.db.select().from(schema.auditLog), await lastBackups(5), warn.mock.calls]);
      expect(recorded).not.toContain(FAKE_S3_KEYS.accessKeyId);
      expect(recorded).not.toContain(FAKE_S3_KEYS.secretAccessKey);
    } finally {
      warn.mockRestore();
    }
  });

  it("reports incomplete settings as a failed copy, and tries the hook and S3 independently", async () => {
    vi.stubEnv("BACKUP_S3_BUCKET", "");
    vi.stubEnv("BACKUP_REMOTE_HOOK", path.join(root, "backup-hook"));
    resetConfigForTests();
    hookResult(new Error("hook failed"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(runBackupNow()).resolves.toMatchObject({
        ok: true,
        remoteOk: false,
        error: "Remote backup hook failed; S3 upload failed: Not set: BACKUP_S3_BUCKET",
      });
    } finally {
      warn.mockRestore();
    }
    expect(fake.objects.size).toBe(0);
    await expect(offsiteStatus()).resolves.toMatchObject({ configured: true, problem: "Not set: BACKUP_S3_BUCKET", target: null });
  });

  it("says copies are off when nothing is set", async () => {
    for (const name of S3_ENV_NAMES) vi.stubEnv(name, "");
    await expect(runBackupNow()).resolves.toMatchObject({ remoteOk: true, error: null });
    await expect(offsiteStatus()).resolves.toMatchObject({ configured: false, target: null, lastUploadAt: null });
  });
});
