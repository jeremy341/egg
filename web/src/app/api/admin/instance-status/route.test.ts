import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { resetConfigForTests } from "@/server/config";
import type { SessionUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { HttpError, authed } from "@/server/http";
import { useFreshDb } from "@/server/test/db";

vi.mock("@/server/http", async (original) => ({
  ...(await original<typeof import("@/server/http")>()),
  authed: vi.fn(),
}));

import { GET } from "@/app/api/admin/instance-status/route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
const admin: SessionUser = { id: "instance-status-admin", name: "Admin", email: null, hackClubId: "admin" };
const optionalEnvKeys = ["EMAIL_WEBHOOK_URL", "EMAIL_WEBHOOK_SECRET", "SECURITY_EVENT_WEBHOOK_URL"] as const;
const originalOptionalEnv = new Map(optionalEnvKeys.map((key) => [key, process.env[key]]));

beforeAll(async () => {
  ctx = await useFreshDb();
});

afterAll(async () => {
  await ctx.cleanup();
});

beforeEach(async () => {
  vi.unstubAllEnvs();
  for (const key of optionalEnvKeys) delete process.env[key];
  vi.stubEnv("APP_SECRET", "instance-status-route-app-secret-for-tests");
  vi.stubEnv("APP_URL", "https://egg.example.test");
  vi.stubEnv("PASSWORD_ACCOUNTS", "1");
  vi.stubEnv("EMAIL_CODE_SIGNIN", "0");
  vi.stubEnv("SIGNUP_MODE", "closed");
  vi.stubEnv("LOCAL_MODE", "0");
  vi.stubEnv("LOCAL_MODE_ALLOW_REMOTE", "0");
  vi.stubEnv("DEV_LOGIN", "0");
  vi.stubEnv("TRUST_PROXY", "1");
  vi.stubEnv("RUN_WORKER", "0");
  vi.stubEnv("AUTH_OIDC_ISSUER", "");
  vi.stubEnv("AUTH_OIDC_CLIENT_ID", "");
  vi.stubEnv("AUTH_OIDC_CLIENT_SECRET", "");
  vi.stubEnv("SETUP_TOKEN", "");
  vi.stubEnv("SECURITY_REPORT_ADMIN_ID", admin.id);
  resetConfigForTests();
  await ctx.db.delete(schema.instanceAdmins);
  vi.mocked(authed).mockReset().mockResolvedValue(admin);
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const key of optionalEnvKeys) {
    const value = originalOptionalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfigForTests();
});

function request() {
  return new NextRequest("https://egg.example.test/api/admin/instance-status", {
    headers: { origin: "https://egg.example.test" },
  });
}

describe("GET /api/admin/instance-status", () => {
  it("returns 401 for a signed-out request", async () => {
    vi.mocked(authed).mockRejectedValue(new HttpError(401, "Sign in required", "unauthorized"));
    const response = await GET(request(), undefined);
    expect(response.status).toBe(401);
  });

  it("returns 403 for a signed-in non-administrator", async () => {
    vi.mocked(authed).mockResolvedValue({ ...admin, id: "ordinary-user" });
    const response = await GET(request(), undefined);
    expect(response.status).toBe(403);
  });

  it("returns checks to an instance administrator without caching the result", async () => {
    const response = await GET(request(), undefined);
    const body = await response.json() as { checks: { id: string; status: string }[] };
    expect(response.status).toBe(200);
    expect(body.checks.map((entry) => entry.id)).toContain("database-migrations");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
