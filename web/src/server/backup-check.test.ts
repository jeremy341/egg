import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { upsertUser } from "@/server/auth/session";
import { checkBackup, listBackups, parseCheckOutput } from "@/server/backup-check";
import { runBackupNow } from "@/server/backups";
import { resetConfigForTests } from "@/server/config";
import { newId } from "@/server/crypto";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";

vi.mock("@/server/http", async (original) => ({
  ...(await original<typeof import("@/server/http")>()),
  authed: vi.fn(),
}));

import { authed } from "@/server/http";
import { POST } from "@/app/api/admin/backups/[id]/check/route";

describe("parseCheckOutput", () => {
  it("keeps the result lines and takes server folders out of the details", () => {
    const lines = parseCheckOutput(
      ["noise", "PASS integrity_check: ok", "FAIL open: could not open /tmp/egg-x/restore-check.db", "SKIP sealed value: none", "RESULT FAIL: 1 required check(s) failed"].join("\n"),
      ["/tmp/egg-x"]
    );
    expect(lines).toEqual([
      { status: "pass", name: "integrity_check", detail: "ok" },
      { status: "fail", name: "open", detail: "could not open …/restore-check.db" },
      { status: "skip", name: "sealed value", detail: "none" },
    ]);
  });
});

// Each check starts a Node process that loads libSQL, which is slow on Windows.
describe("checkBackup", { timeout: 180_000 }, () => {
  let ctx: Awaited<ReturnType<typeof useFreshDb>>;
  let work: string;
  let admin: Awaited<ReturnType<typeof upsertUser>>;

  beforeAll(async () => {
    work = await mkdtemp(path.join(tmpdir(), "egg-check-test-"));
    vi.stubEnv("BACKUP_DIR", work);
    vi.stubEnv("APP_URL", "https://egg.example.com");
    ctx = await useFreshDb();
    resetConfigForTests();
    admin = await upsertUser({ id: "check-admin", name: "Admin", email: null, slackId: null });
    await ctx.db.insert(schema.instanceAdmins).values({ userId: admin.id, grantedBy: admin.id, grantedAt: new Date() });
  });
  afterAll(async () => {
    await ctx.cleanup();
    await rm(work, { recursive: true, force: true, maxRetries: 100, retryDelay: 100 }).catch(() => {});
    vi.unstubAllEnvs();
    resetConfigForTests();
  });

  const post = (id: string) =>
    POST(
      new NextRequest(`https://egg.example.com/api/admin/backups/${id}/check`, { method: "POST", headers: { origin: "https://egg.example.com" } }),
      { params: Promise.resolve({ id }) }
    );

  it("proves a real backup through the route, leaves the file alone and remembers the result", async () => {
    const run = await runBackupNow(admin.id);
    expect(run?.ok).toBe(true);
    const file = path.join(work, run!.file!);
    const before = await readFile(file);
    vi.mocked(authed).mockResolvedValue(admin);

    const response = await post(run!.id);
    const body = (await response.json()) as { check: { ok: boolean; lines: { name: string; status: string }[] } };
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.check.ok, JSON.stringify(body)).toBe(true);
    expect(body.check.lines.map((line) => line.name)).toContain("integrity_check");
    expect(JSON.stringify(body)).not.toContain(process.env.APP_SECRET as string);
    expect((await readFile(file)).equals(before)).toBe(true);
    expect(await readdir(work)).toEqual([run!.file]);
    expect((await listBackups())[0]).toMatchObject({ id: run!.id, available: true, lastCheck: { ok: true } });
  });

  it("reports a damaged file as a failed check, and a missing one as gone", async () => {
    const [run] = await listBackups();
    await writeFile(path.join(work, run.file!), "not a gzip file");
    const check = await checkBackup(admin.id, run.id);
    expect(check?.ok).toBe(false);
    expect(check?.lines.some((line) => line.status === "fail")).toBe(true);
    expect((await listBackups())[0].lastCheck?.ok).toBe(false);

    await rm(path.join(work, run.file!));
    expect((await listBackups())[0].available).toBe(false);
    await expect(checkBackup(admin.id, run.id)).rejects.toMatchObject({ status: 409, code: "backup_missing" });
  });

  it("never opens a file name Egg did not write", async () => {
    const id = newId();
    await writeFile(path.join(work, "other.db.gz"), "x");
    await ctx.db.insert(schema.backupRuns).values({ id, startedAt: new Date(), finishedAt: new Date(), ok: true, remoteOk: true, file: "other.db.gz", bytes: 1, error: null });
    await expect(checkBackup(admin.id, id)).rejects.toMatchObject({ code: "backup_missing" });
    await expect(checkBackup(admin.id, newId())).rejects.toMatchObject({ status: 404 });
  });

  it("refuses anyone who is not an administrator", async () => {
    vi.mocked(authed).mockResolvedValue({ id: "ordinary-user", name: "User", email: null, hackClubId: "user" });
    expect((await post(newId())).status).toBe(403);
  });
});
