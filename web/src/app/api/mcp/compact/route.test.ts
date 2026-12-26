import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { createApiToken, SCOPES } from "@/server/api-tokens";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { rateLimiter } from "@/server/rate-limit";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import { DELETE, GET, POST } from "@/app/api/mcp/compact/route";

/**
 * Route-level checks for /api/mcp/compact. The three tools' behaviour is covered in
 * server/mcp-compact.test.ts; here we check the HTTP edge: envelopes, status codes,
 * the query string, the body cap and bearer auth on this second endpoint.
 */

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
let fullToken: string;

const MAX_BODY_BYTES = 100 * 1024;

type Envelope = {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: { [key: string]: unknown };
  error?: { code: number; message: string };
};

const send = (body: unknown, secret: string | null = fullToken, query = "", headers: Record<string, string> = {}) =>
  POST(
    new NextRequest(`http://localhost:3000/api/mcp/compact${query}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(secret ? { authorization: `Bearer ${secret}` } : {}), ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    undefined
  );
const envelope = async (res: Response) => (await res.json()) as Envelope;

beforeAll(async () => {
  ctx = await useFreshDb();
  userId = (await upsertUser({ id: "route-compact-user", name: "Sam", email: null, slackId: null })).id;
  fullToken = (await createApiToken(userId, { name: "compact", scopes: [...SCOPES] })).secret;
});
afterAll(async () => ctx.cleanup());
beforeEach(() => rateLimiter().clear());

describe("HTTP methods", () => {
  it("accepts only POST, like the full MCP endpoint", async () => {
    for (const method of [GET, DELETE]) {
      const res = await method(
        new NextRequest("http://localhost:3000/api/mcp/compact", { headers: { authorization: `Bearer ${fullToken}` } }),
        undefined
      );
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
  });
});

describe("body cap", () => {
  /** A valid ping message padded with ASCII whitespace to exactly `bytes` bytes. */
  const paddedPing = (bytes: number) => {
    const head = '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"';
    const tail = '"}}';
    return head + "x".repeat(bytes - head.length - tail.length) + tail;
  };

  it("accepts a message right at the cap", async () => {
    const body = paddedPing(MAX_BODY_BYTES);
    expect(Buffer.byteLength(body, "utf8")).toBe(MAX_BODY_BYTES);
    const res = await send(body);
    expect(res.status).toBe(200);
    expect((await envelope(res)).result).toEqual({});
  });

  it("refuses one byte over the cap with a 413", async () => {
    const res = await send(paddedPing(MAX_BODY_BYTES + 1));
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: { code: "too_large" } });
  });
});

describe("Idempotency-Key", () => {
  it("runs a write once for the header or the idempotencyKey argument, as /api/mcp does", async () => {
    const serverId = (await createServer(userId, "compact-idem")).id;
    const create = (name: string, port: number, extra: Record<string, unknown> = {}) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "call_api",
        arguments: {
          operationId: "create_project",
          arguments: { serverId, name, port, runtime: "node", repoUrl: "https://github.com/sam/compact.git", ...extra },
        },
      },
    });
    const named = async (name: string) => (await ctx.db.select().from(schema.projects).where(eq(schema.projects.name, name))).length;

    for (const [name, port, extra, headers] of [
      ["By Header", 3970, {}, { "Idempotency-Key": "compact-1" }],
      ["By Argument", 3971, { idempotencyKey: "compact-2" }, {}],
    ] as const) {
      const first = await envelope(await send(create(name, port, extra), fullToken, "", headers));
      const again = await envelope(await send(create(name, port, extra), fullToken, "", headers));
      // The same answer; only the random marker around untrusted data differs.
      const unmarked = (e: Envelope) => JSON.stringify(e.result).replace(/egg-untrusted\|[0-9a-f]+/g, "egg-untrusted");
      expect(unmarked(again)).toBe(unmarked(first));
      expect(first.result?.isError).toBeFalsy();
      expect(await named(name)).toBe(1);
    }
    const bad = await envelope(await send(create("Bad Key", 3972), fullToken, "", { "Idempotency-Key": "has space" }));
    expect(bad.error?.code).toBe(-32602);
    expect(await named("Bad Key")).toBe(0);
  });
});
