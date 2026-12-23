import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetConfigForTests } from "@/server/config";
import type { SessionUser } from "@/server/auth/session";
import { upsertUser } from "@/server/auth/session";
import { RATE_LIMITS, rateLimiter } from "@/server/rate-limit";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";

vi.mock("@/server/http", async (original) => ({
  ...(await original<typeof import("@/server/http")>()),
  authed: vi.fn(),
}));

import { authed } from "@/server/http";
import { GET, POST } from "@/app/api/admin/backups/route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let work: string;
let admin: SessionUser;

beforeAll(async () => {
  work = await mkdtemp(path.join(tmpdir(), "egg-admin-backup-test-"));
  vi.stubEnv("BACKUP_DIR", path.join(work, "backups"));
  vi.stubEnv("BACKUP_SCHEDULE_HOURS", "");
  ctx = await useFreshDb();
});

afterAll(async () => {
  await ctx.cleanup();
  await rm(work, { recursive: true, force: true, maxRetries: 100, retryDelay: 100 }).catch(() => {});
  vi.unstubAllEnvs();
  resetConfigForTests();
});

beforeEach(async () => {
  vi.stubEnv("APP_URL", "https://egg.example.com");
  vi.stubEnv("BACKUP_DIR", path.join(work, "backups"));
  vi.stubEnv("BACKUP_SCHEDULE_HOURS", "");
  resetConfigForTests();
  rateLimiter().clear();
  await ctx.db.delete(schema.backupRuns);
  await ctx.db.delete(schema.auditLog);
  await ctx.db.delete(schema.instanceAdmins);
  await ctx.db.delete(schema.users);
  admin = await upsertUser({ id: "backup-admin", name: "Admin", email: "admin@example.com", slackId: null });
  await ctx.db.insert(schema.instanceAdmins).values({ userId: admin.id, grantedBy: admin.id, grantedAt: new Date() });
  vi.mocked(authed).mockResolvedValue(admin);
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

function request(method: "GET" | "POST") {
  return new NextRequest("https://egg.example.com/api/admin/backups", {
    method,
    headers: { origin: "https://egg.example.com" },
  });
}

describe("admin database backups API", () => {
  it("refuses authenticated non-administrators for reads and manual runs", async () => {
    vi.mocked(authed).mockResolvedValue({ id: "ordinary-user", name: "User", email: null, hackClubId: "user" });
    expect((await GET(request("GET"), undefined)).status).toBe(403);
    expect((await POST(request("POST"), undefined)).status).toBe(403);
  });

  it("returns status and history to an administrator, then returns the manual run result", async () => {
    const response = await GET(request("GET"), undefined);
    const status = await response.json() as { status: { enabled: boolean }; runs: unknown[] };
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(status.status.enabled).toBe(false);
    expect(status.runs).toEqual([]);

    const created = await POST(request("POST"), undefined);
    const body = await created.json() as { result: { ok: boolean; file: string } };
    expect(created.status).toBe(200);
    expect(body.result.ok).toBe(true);
    expect(body.result.file).toMatch(/^egg-\d{8}-\d{6}\.db\.gz$/);
  });

  it("uses the existing admin rate limit before starting another run", async () => {
    const { limit, windowMs } = RATE_LIMITS.adminGrant;
    for (let i = 0; i < limit; i++) rateLimiter().check(`adminGrant:${admin.id}`, limit, windowMs);
    const response = await POST(request("POST"), undefined);
    expect(response.status).toBe(429);
  });
});
