import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";

vi.mock("@/server/auth/current", () => ({ getCurrentUser: vi.fn(), requireUser: vi.fn() }));

import { getCurrentUser } from "@/server/auth/current";
import { GET, POST } from "@/app/api/databases/[id]/offsite-copies/route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
const t0 = new Date("2026-12-01T12:00:00Z");
const ORIGIN = "http://localhost:3000";
const req = (method: string) => new NextRequest(`${ORIGIN}/api/databases/d/offsite-copies`, { method, headers: { origin: ORIGIN } });
const params = { params: Promise.resolve({ id: "d" }) };
const as = (id: string | null) => vi.mocked(getCurrentUser).mockResolvedValue((id ? { id } : null) as never);

beforeAll(async () => {
  ctx = await useFreshDb();
  await ctx.db.insert(schema.users).values(["owner", "other"].map((id) => ({ id, hackClubId: id, name: id, email: null, createdAt: t0 })));
  await ctx.db.insert(schema.servers).values({ id: "s", userId: "owner", nestUsername: "owner", host: "host", publicKey: "key", privateKeyEnc: "sealed", keyFingerprint: "fp", createdAt: t0 });
  await ctx.db.insert(schema.databases).values({ id: "d", userId: "owner", serverId: "s", name: "main-db", engine: "postgres", version: "17", envName: "DATABASE_URL", hostPort: 15432, passwordEnc: "sealed", state: "running", createdAt: t0, updatedAt: t0 });
});
afterAll(async () => ctx.cleanup());

describe("off-server copy routes", () => {
  it("refuse the signed out and anyone but the owner", async () => {
    for (const [who, status] of [[null, 401], ["other", 404]] as const) {
      as(who);
      expect((await GET(req("GET"), params)).status).toBe(status);
      expect((await POST(req("POST"), params)).status).toBe(status);
    }
  });

  it("tell the owner when S3 is not set up", async () => {
    vi.stubEnv("BACKUP_S3_BUCKET", "");
    vi.stubEnv("BACKUP_S3_ENDPOINT", "");
    vi.stubEnv("BACKUP_S3_ACCESS_KEY_ID", "");
    vi.stubEnv("BACKUP_S3_SECRET_ACCESS_KEY", "");
    as("owner");
    await expect((await GET(req("GET"), params)).json()).resolves.toMatchObject({ configured: false, copies: [] });
    vi.unstubAllEnvs();
  });
});
