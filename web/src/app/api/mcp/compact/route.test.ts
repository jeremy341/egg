import { readFileSync } from "node:fs";
import path from "node:path";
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

/** The cap is private to the route module, so read it instead of guessing a number. */
const MAX_BODY_BYTES = (() => {
  const src = readFileSync(path.join(__dirname, "route.ts"), "utf8");
  const m = /const MAX_BODY_BYTES = (\d+) \* 1024;/.exec(src);
  if (!m) throw new Error("The compact MCP body cap was not found in its route.");
  return Number(m[1]) * 1024;
})();

type Envelope = {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: { [key: string]: unknown };
  error?: { code: number; message: string };
};

const rpc = (method: string, params?: unknown, id: number | string = 1) => ({ jsonrpc: "2.0", id, method, params });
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

describe("bearer auth", () => {
  it("answers an authenticated message with Cache-Control: no-store", async () => {
    const res = await send(rpc("ping"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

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

describe("JSON-RPC envelope", () => {
  it("answers malformed JSON with a parse-error envelope and id null", async () => {
    const res = await send("{{{");
    expect(res.status).toBe(400);
    expect(await envelope(res)).toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    });
  });

  it("refuses batches and messages that are not JSON-RPC 2.0 with -32600", async () => {
    for (const bad of [[rpc("ping")], {}, { id: 1 }, { jsonrpc: "1.0", id: 1, method: "ping" }, "5"]) {
      const res = await send(bad);
      expect(res.status).toBe(400);
      expect(await envelope(res)).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } });
    }
  });

  it("echoes the id, string ids included, on results and errors", async () => {
    const pong = await envelope(await send(rpc("ping", undefined, "abc-1")));
    expect(pong).toMatchObject({ jsonrpc: "2.0", id: "abc-1", result: {} });
    const missing = await envelope(await send(rpc("nope", undefined, 7)));
    expect(missing).toMatchObject({ jsonrpc: "2.0", id: 7, error: { code: -32601 } });
  });

  it("answers notifications and client responses with 202 and an empty body", async () => {
    for (const msg of [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 9, result: {} },
    ]) {
      const res = await send(msg);
      expect(res.status).toBe(202);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toBe("");
    }
  });
});

describe("toolset and scope URL params", () => {
  it("rejects unknown toolsets and scopes with a 400 validation error", async () => {
    for (const query of ["?toolsets=nope", "?scope=nope"]) {
      const res = await send(rpc("ping"), fullToken, query);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatchObject({ code: "validation" });
      expect(body.jsonrpc).toBeUndefined();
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
    expect(await res.json()).toMatchObject({
      error: { code: "too_large", message: "The request body is too large." },
    });
  });
});
