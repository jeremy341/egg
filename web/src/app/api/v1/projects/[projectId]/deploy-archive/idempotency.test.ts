import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { createApiToken } from "@/server/api-tokens";
import { upsertUser } from "@/server/auth/session";
import { createProject } from "@/server/projects";
import { rateLimiter } from "@/server/rate-limit";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

const deployMock = vi.hoisted(() => vi.fn());
vi.mock("@/server/api-v1-deploy-archive", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/api-v1-deploy-archive")>()),
  apiDeployArchive: deployMock,
}));

import { POST } from "./route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let token: string;
let projectId: string;

beforeAll(async () => {
  ctx = await useFreshDb();
  const me = await upsertUser({ id: "archive-idem-1", name: "Sam", email: null, slackId: null });
  token = (await createApiToken(me.id, { name: "archive-idem", scopes: ["projects:write"] })).secret;
  const server = await createServer(me.id, "archive-idem");
  projectId = (await createProject(me.id, { serverId: server.id, name: "Archive", repoUrl: "https://github.com/sam/archive", runtime: "node", port: 3000 })).id;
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

const send = (body: string | ReadableStream<Uint8Array>, bearer = token) =>
  POST(
    new NextRequest(`http://localhost/api/v1/projects/${projectId}/deploy-archive`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "idempotency-key": "retry-1" },
      body: typeof body === "string" ? new Uint8Array(gzipSync(body)) : body,
      duplex: "half",
    }),
    { params: Promise.resolve({ projectId }) }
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

  it("refuses another account's project before taking a slot or reading the body", async () => {
    const other = await upsertUser({ id: "archive-idem-2", name: "Kim", email: null, slackId: null });
    const secret = (await createApiToken(other.id, { name: "archive-idem", scopes: ["projects:write"] })).secret;
    const pull = vi.fn();
    const res = await send(new ReadableStream({ pull }, { highWaterMark: 0 }), secret);
    expect(res.status).toBe(404);
    expect(pull).not.toHaveBeenCalled();
  });
});
