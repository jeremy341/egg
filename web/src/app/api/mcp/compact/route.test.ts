import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { createApiToken, SCOPES } from "@/server/api-tokens";
import { upsertUser } from "@/server/auth/session";
import { rateLimiter } from "@/server/rate-limit";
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
