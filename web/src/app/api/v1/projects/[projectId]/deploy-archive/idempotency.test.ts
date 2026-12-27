import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { createApiToken } from "@/server/api-tokens";
import { upsertUser } from "@/server/auth/session";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";

const deployMock = vi.hoisted(() => vi.fn());
vi.mock("@/server/api-v1-deploy-archive", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/api-v1-deploy-archive")>()),
  apiDeployArchive: deployMock,
}));

import { POST } from "./route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let token: string;

beforeAll(async () => {
  ctx = await useFreshDb();
  const me = await upsertUser({ id: "archive-idem-1", name: "Sam", email: null, slackId: null });
  token = (await createApiToken(me.id, { name: "archive-idem", scopes: ["projects:write"] })).secret;
});
afterAll(async () => ctx.cleanup());
beforeEach(() => {
  rateLimiter().clear();
  let n = 0;
  deployMock.mockImplementation(async (_p, _id, body: ReadableStream<Uint8Array>) => {
    await new Response(body).arrayBuffer();
    return { deploymentId: `deployment-${++n}` };
  });
});

const send = (body: string) =>
  POST(
    new NextRequest("http://localhost/api/v1/projects/project-1/deploy-archive", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "idempotency-key": "retry-1" },
      body: new Uint8Array(gzipSync(body)),
    }),
    { params: Promise.resolve({ projectId: "project-1" }) }
  );

describe("Idempotency-Key on deploy-archive", () => {
  it("replays a retry instead of deploying twice, and refuses a different archive", async () => {
    const first = await send("archive-a");
    const retry = await send("archive-a");
    expect(first.status).toBe(201);
    expect(retry.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await retry.json()).toEqual(await first.json());
    expect(deployMock).toHaveBeenCalledTimes(1);
    expect((await send("archive-b")).status).toBe(422);
  });
});
