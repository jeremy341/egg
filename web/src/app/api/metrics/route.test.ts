import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { resetConfigForTests } from "@/server/config";
import { RATE_LIMITS, rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";
import { GET } from "./route";

const TOKEN = "metrics-scrape-token-with-32-bytes";
let ctx: Awaited<ReturnType<typeof useFreshDb>>;

function request(path = "/api/metrics", authorization?: string, ip = "203.0.113.71") {
  return new NextRequest(`http://localhost:3000${path}`, {
    headers: {
      "x-forwarded-for": ip,
      ...(authorization ? { authorization } : {}),
    },
  });
}

beforeEach(async () => {
  vi.stubEnv("METRICS_TOKEN", TOKEN);
  vi.stubEnv("TRUST_PROXY", "1");
  resetConfigForTests();
  ctx = await useFreshDb();
  rateLimiter().clear();
});

afterEach(async () => {
  rateLimiter().clear();
  await ctx.cleanup();
  vi.unstubAllEnvs();
  resetConfigForTests();
});

describe("GET /api/metrics", () => {
  it.each(["unset", "blank"])("answers as not found when METRICS_TOKEN is %s", async (setting) => {
    if (setting === "unset") delete process.env.METRICS_TOKEN;
    else process.env.METRICS_TOKEN = "   ";
    resetConfigForTests();

    const res = await GET(request("/api/metrics", `Bearer ${TOKEN}`));

    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it.each([undefined, "Bearer wrong-token"])("requires its bearer token (%s)", async (authorization) => {
    const res = await GET(request("/api/metrics", authorization));

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("does not accept a token in the query string", async () => {
    const res = await GET(request(`/api/metrics?token=${encodeURIComponent(TOKEN)}`));

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
  });

  it("returns Prometheus text with the exact exposition content type and no-store", async () => {
    const res = await GET(request("/api/metrics", `Bearer ${TOKEN}`));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toContain("# TYPE egg_users_total gauge");
  });

  it("returns 429 with Retry-After when the generous address limit is full", async () => {
    const limit = RATE_LIMITS.ingressMetrics;
    for (let i = 0; i < limit.limit; i++) rateLimiter().check("ingress-metrics:203.0.113.72", limit.limit, limit.windowMs);

    const res = await GET(request("/api/metrics", `Bearer ${TOKEN}`, "203.0.113.72"));

    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});
