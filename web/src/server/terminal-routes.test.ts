import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { HttpError } from "@/server/http";
import { RATE_LIMITS, rateLimiter } from "@/server/rate-limit";
import { TerminalManager } from "@/server/terminal";
import type { ShellHandle } from "@/server/ssh/shell";

const auth = vi.hoisted(() => ({ user: null as { id: string } | null }));
vi.mock("@/server/auth/current", () => ({
  getCurrentUser: async () => auth.user,
}));

// Ownership and the terminal switch are covered in terminal-permissions.test.ts.
vi.mock("@/server/permission-guards", () => ({
  requireProjectFeature: async () => ({}),
  requireServerFeature: async () => {},
}));
vi.mock("@/server/projects", async (original) => ({
  ...(await original<typeof import("@/server/projects")>()),
  getProjectForUser: async () => ({}),
}));

import { GET as getActive, POST as openTerminal } from "@/app/api/projects/[id]/terminal/route";
import { DELETE as closeTerminal } from "@/app/api/projects/[id]/terminal/[sessionId]/route";
import { POST as sendInput } from "@/app/api/projects/[id]/terminal/[sessionId]/input/route";
import { POST as resizeTerminal } from "@/app/api/projects/[id]/terminal/[sessionId]/resize/route";
import { GET as streamOutput } from "@/app/api/projects/[id]/terminal/[sessionId]/stream/route";

class FakeShell implements ShellHandle {
  written: string[] = [];
  sizes: { cols: number; rows: number }[] = [];
  private data: ((c: Buffer) => void) | null = null;
  write(d: string) {
    this.written.push(d);
  }
  resize(cols: number, rows: number) {
    this.sizes.push({ cols, rows });
  }
  onData(cb: (c: Buffer) => void) {
    this.data = cb;
  }
  onClose() {}
  close() {}
  emit(t: string) {
    this.data?.(Buffer.from(t));
  }
}

const ALICE = { id: "user-alice" };
const BOB = { id: "user-bob" };
const ORIGIN = "http://localhost:3000";

let shells: FakeShell[];

beforeEach(() => {
  shells = [];
  // Opening a terminal now spends from the slow SSH bucket, so each test starts with a fresh allowance.
  rateLimiter().clear();
  const manager = new TerminalManager({
    getProject: async (userId, projectId) => {
      const owner = projectId === "p-alice" ? ALICE.id : BOB.id;
      if (userId !== owner) throw new HttpError(404, "Project not found", "not_found");
      return { id: projectId, serverId: "s", slug: "app" };
    },
    connect: async () => {
      const shell = new FakeShell();
      shells.push(shell);
      return { shell, uid: 0, host: "demo.hackclub.app" };
    },
    audit: async () => {},
  });
  (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("egg.terminal-manager")] = manager;
  auth.user = ALICE;
});

function req(path: string, method: string, body?: unknown, headers: Record<string, string> = {}) {
  return new NextRequest(`${ORIGIN}${path}`, {
    method,
    headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const ctx = (id: string, sessionId?: string) => ({
  params: Promise.resolve({ id, sessionId: sessionId ?? "" }),
});

async function openAsAlice() {
  const res = await openTerminal(
    req("/api/projects/p-alice/terminal", "POST", { cols: 90, rows: 30 }),
    ctx("p-alice")
  );
  expect(res.status).toBe(201);
  return (await res.json()) as { sessionId: string; banner: string; identity: string };
}

describe("terminal routes", () => {
  it("opens a session and returns the id and identity", async () => {
    const s = await openAsAlice();
    expect(s.sessionId).toHaveLength(22);
    expect(s.identity).toBe("root");
  });

  it("requires sign-in on every route", async () => {
    const s = await openAsAlice();
    auth.user = null;
    const id = s.sessionId;
    const results = await Promise.all([
      openTerminal(req("/x", "POST", {}), ctx("p-alice")),
      getActive(req("/x", "GET"), ctx("p-alice")),
      sendInput(req("/x", "POST", { data: "ls" }), ctx("p-alice", id)),
      resizeTerminal(req("/x", "POST", { cols: 80, rows: 24 }), ctx("p-alice", id)),
      streamOutput(req("/x", "GET"), ctx("p-alice", id)),
      closeTerminal(req("/x", "DELETE"), ctx("p-alice", id)),
    ]);
    expect(results.map((r) => r.status)).toEqual([401, 401, 401, 401, 401, 401]);
  });

  it("will not open a terminal on a project that belongs to someone else", async () => {
    auth.user = BOB;
    const res = await openTerminal(req("/x", "POST", {}), ctx("p-alice"));
    expect(res.status).toBe(404);
    expect(shells).toHaveLength(0);
  });

  it("answers 404 to another user for input, resize, stream and close, and leaves the session alone", async () => {
    const s = await openAsAlice();
    auth.user = BOB;
    // Bob guesses Alice's project id and session id.
    const bad = [
      await sendInput(req("/x", "POST", { data: "id\n" }), ctx("p-alice", s.sessionId)),
      await resizeTerminal(req("/x", "POST", { cols: 80, rows: 24 }), ctx("p-alice", s.sessionId)),
      await streamOutput(req("/x", "GET"), ctx("p-alice", s.sessionId)),
      await closeTerminal(req("/x", "DELETE"), ctx("p-alice", s.sessionId)),
      // ...or uses his own project id with her session id.
      await sendInput(req("/x", "POST", { data: "id\n" }), ctx("p-bob", s.sessionId)),
    ];
    expect(bad.map((r) => r.status)).toEqual([404, 404, 404, 404, 404]);
    expect(shells[0].written).toEqual([]);
    expect(shells[0].sizes).toEqual([]);
    // Same answer as a session id that never existed, so existence is not revealed.
    const never = await sendInput(req("/x", "POST", { data: "id\n" }), ctx("p-alice", "A".repeat(22)));
    expect(never.status).toBe(404);
    expect(await never.json()).toEqual(await bad[0].json());
    // Bob cannot see Alice's open terminal through the status route either.
    const active = await getActive(req("/x", "GET"), ctx("p-alice"));
    expect(active.status).toBe(200);
    expect(await active.json()).toEqual({ sessions: [] });
    // And it still works for Alice.
    auth.user = ALICE;
    const ok = await sendInput(req("/x", "POST", { data: "pwd\n" }), ctx("p-alice", s.sessionId));
    expect(ok.status).toBe(200);
    expect(shells[0].written).toEqual(["pwd\n"]);
  });

  it("rejects input from another origin, even from the owner", async () => {
    const s = await openAsAlice();
    const res = await sendInput(
      req("/x", "POST", { data: "ls\n" }, { origin: "https://evil.example" }),
      ctx("p-alice", s.sessionId)
    );
    expect(res.status).toBe(403);
    expect(shells[0].written).toEqual([]);
    const del = await closeTerminal(
      req("/x", "DELETE", undefined, { origin: "https://evil.example" }),
      ctx("p-alice", s.sessionId)
    );
    expect(del.status).toBe(403);
  });

  it("caps input at 8 KB and validates it", async () => {
    const s = await openAsAlice();
    const big = await sendInput(req("/x", "POST", { data: "x".repeat(8193) }), ctx("p-alice", s.sessionId));
    expect(big.status).toBe(400);
    const huge = await sendInput(
      req("/x", "POST", { data: "x" }, { "content-length": String(1024 * 1024) }),
      ctx("p-alice", s.sessionId)
    );
    expect(huge.status).toBe(413);
    const multibyte = await sendInput(req("/x", "POST", { data: "€".repeat(2800) }), ctx("p-alice", s.sessionId));
    expect(multibyte.status).toBe(413);
    const empty = await sendInput(req("/x", "POST", { data: "" }), ctx("p-alice", s.sessionId));
    expect(empty.status).toBe(400);
    const fine = await sendInput(req("/x", "POST", { data: "x".repeat(8192) }), ctx("p-alice", s.sessionId));
    expect(fine.status).toBe(200);
  });

  it("stops reading a body that has no Content-Length once it passes the cap", async () => {
    const s = await openAsAlice();
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 20; i++) c.enqueue(enc.encode("x".repeat(8 * 1024)));
        c.close();
      },
    });
    const chunked = new NextRequest(
      new Request(`${ORIGIN}/x`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body,
        duplex: "half",
      } as RequestInit)
    );
    expect((await sendInput(chunked, ctx("p-alice", s.sessionId))).status).toBe(413);
    expect(shells[0].written).toEqual([]);
  });

  it("resizes inside the bounds and refuses outside them", async () => {
    const s = await openAsAlice();
    const ok = await resizeTerminal(req("/x", "POST", { cols: 120, rows: 40 }), ctx("p-alice", s.sessionId));
    expect(ok.status).toBe(200);
    const bad = await resizeTerminal(req("/x", "POST", { cols: 5, rows: 40 }), ctx("p-alice", s.sessionId));
    expect(bad.status).toBe(400);
    expect(shells[0].sizes).toEqual([{ cols: 120, rows: 40 }]);
  });

  it("shares the terminalInput bucket between input and resize, and refuses over-limit resizes", async () => {
    const s = await openAsAlice();
    for (let i = 0; i < RATE_LIMITS.terminalInput.limit; i++) {
      const res = await sendInput(req("/x", "POST", { data: "x" }), ctx("p-alice", s.sessionId));
      expect(res.status).toBe(200);
    }
    expect(shells[0].written).toHaveLength(RATE_LIMITS.terminalInput.limit);
    const before = shells[0].sizes.length;
    const blocked = await resizeTerminal(req("/x", "POST", { cols: 80, rows: 24 }), ctx("p-alice", s.sessionId));
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(shells[0].sizes).toHaveLength(before);
    // Another user has their own allowance: they get past the gate to the session lookup's 404.
    auth.user = BOB;
    expect((await resizeTerminal(req("/x", "POST", { cols: 80, rows: 24 }), ctx("p-alice", s.sessionId))).status).toBe(404);
  });

  it("opens three terminals per project and lists them", async () => {
    for (let i = 0; i < 3; i++) await openAsAlice();
    const fourth = await openTerminal(req("/x", "POST", {}), ctx("p-alice"));
    expect(fourth.status).toBe(409);
    const list = await getActive(req("/x", "GET"), ctx("p-alice"));
    expect((await list.json()).sessions).toHaveLength(3);
  });

  it("resumes a stream from an offset, and says to clear the screen when it cannot", async () => {
    const s = await openAsAlice();
    shells[0].emit("hello world");
    const read = async (query: string) => {
      const stop = new AbortController();
      const res = await streamOutput(
        new NextRequest(`${ORIGIN}/x${query}`, { signal: stop.signal }),
        ctx("p-alice", s.sessionId)
      );
      stop.abort();
      return res.text();
    };
    const resumed = await read("?since=6");
    expect(resumed).toContain('data: {"from":6,"reset":false,"replay":5}');
    expect(resumed).toContain(`event: out\ndata: ${Buffer.from("world").toString("base64")}`);
    // Past the end, or not a number: the whole buffer, on a clean screen.
    for (const query of ["", "?since=99", "?since=-1"]) {
      expect(await read(query)).toContain('data: {"from":0,"reset":true,"replay":11}');
    }
  });

  it("streams buffered then live output as SSE with no-store, and ends when the session closes", async () => {
    const s = await openAsAlice();
    shells[0].emit("hello ");
    const res = await streamOutput(req("/x", "GET"), ctx("p-alice", s.sessionId));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toContain("no-store");

    shells[0].emit("world");
    const del = await closeTerminal(req("/x", "DELETE"), ctx("p-alice", s.sessionId));
    expect(del.status).toBe(200);

    const text = await res.text(); // resolves because the stream ended
    expect(text).toContain("event: ready");
    expect(text).toContain(`event: out\ndata: ${Buffer.from("hello ").toString("base64")}`);
    expect(text).toContain(`event: out\ndata: ${Buffer.from("world").toString("base64")}`);
    expect(text).toContain('event: end\ndata: {"reason":"closed"}');
  });

  it("treats a malformed session id as not found without looking it up", async () => {
    const res = await sendInput(req("/x", "POST", { data: "x" }), ctx("p-alice", "../../etc/passwd"));
    expect(res.status).toBe(404);
  });

});
