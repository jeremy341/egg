import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { admitRequest, RATE_LIMITS, rateLimiter } from "@/server/rate-limit-core";

const routeMocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  apiDeployArchive: vi.fn(),
}));

vi.mock("@/server/api-v1", () => ({
  endpointById: () => ({
    bucket: "write",
    scope: "projects:write",
    status: 201,
    input: { parse: (value: unknown) => value },
  }),
  enforceApiRate: vi.fn(),
}));
vi.mock("@/server/api-v1-http", () => ({ authenticate: routeMocks.authenticate }));
vi.mock("@/server/api-v1-deploy-archive", () => ({ apiDeployArchive: routeMocks.apiDeployArchive }));
vi.mock("@/server/api-tokens", () => ({ requireScope: vi.fn(), tokenAllowsProject: vi.fn(() => true) }));
vi.mock("@/server/http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/http")>();
  return {
    ...actual,
    handle: (handler: (req: NextRequest, ctx: unknown) => Promise<Response>) =>
      async (req: NextRequest, ctx: unknown) => {
        try {
          return await handler(req, ctx);
        } catch (error) {
          if (!(error instanceof actual.HttpError)) throw error;
          return Response.json(
            { error: { code: error.code, message: error.message } },
            { status: error.status, headers: error.headers }
          );
        }
      },
  };
});

import { POST } from "./route";

describe("POST /api/v1/projects/[projectId]/deploy-archive ingress", () => {
  beforeEach(() => {
    vi.stubEnv("TRUST_PROXY", "1");
    rateLimiter().clear();
    routeMocks.authenticate.mockResolvedValue({
      userId: "archive-ingress-user",
      tokenId: "archive-ingress-token",
      scopes: ["projects:write"],
      projectIds: [],
    });
    routeMocks.apiDeployArchive.mockResolvedValue({ deploymentId: "archive-ingress-deployment" });
  });

  afterEach(() => {
    rateLimiter().clear();
    vi.unstubAllEnvs();
  });

  it("refuses an address that has exhausted the shared ingress budget before accepting its archive", async () => {
    const ip = "203.0.113.242";
    const headers = new Headers({ "x-forwarded-for": ip });
    for (let i = 0; i < RATE_LIMITS.ingress.limit; i++) {
      admitRequest(headers, { trustProxy: true, bucket: "all" });
    }

    const req = new NextRequest("http://localhost/api/v1/projects/project-1/deploy-archive", {
      method: "POST",
      headers: { "x-forwarded-for": ip, authorization: "Bearer archive-ingress-token" },
    });
    const res = await POST(req, { params: Promise.resolve({ projectId: "project-1" }) });

    expect(res.status).toBe(429);
    expect(routeMocks.authenticate).not.toHaveBeenCalled();
    expect(routeMocks.apiDeployArchive).not.toHaveBeenCalled();
  });
});
