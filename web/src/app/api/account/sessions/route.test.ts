import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { SESSION_COOKIE, createSession, upsertUser, userForSessionToken } from "@/server/auth/session";
import { authed } from "@/server/http";
import { resetConfigForTests } from "@/server/config";
import { schema } from "@/server/db";
import { useFreshDb } from "@/server/test/db";
import type { SessionUser } from "@/server/auth/session";
import { GET as listSessions } from "@/app/api/account/sessions/route";
import { DELETE as revokeSession } from "@/app/api/account/sessions/[id]/route";

vi.mock("@/server/http", async (original) => ({
  ...(await original<typeof import("@/server/http")>()),
  authed: vi.fn(),
}));

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let user: SessionUser;

beforeAll(async () => { ctx = await useFreshDb(); });
afterAll(async () => { await ctx.cleanup(); });

beforeEach(async () => {
  vi.stubEnv("APP_URL", "https://egg.example.com");
  vi.stubEnv("APP_SECRET", "s".repeat(32));
  resetConfigForTests();
  vi.mocked(authed).mockReset();
  await ctx.db.delete(schema.sessions);
  await ctx.db.delete(schema.auditLog);
  await ctx.db.delete(schema.instanceAdmins);
  await ctx.db.delete(schema.users);
  user = await upsertUser({ id: "session-owner", name: "Owner", email: null, slackId: null });
  vi.mocked(authed).mockResolvedValue(user);
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

function request(path: string, method: string, token: string) {
  return new NextRequest(`https://egg.example.com${path}`, {
    method,
    headers: {
      cookie: `${SESSION_COOKIE}=${token}`,
      ...(method === "GET" ? {} : { origin: "https://egg.example.com" }),
    },
  });
}

describe("account sessions API", () => {
  it("returns opaque handles, browser labels, expiry, current status and fresh authentication", async () => {
    const current = await createSession(user.id, "Mozilla/5.0 (Windows NT 10.0) Chrome/130.0", undefined, { freshAuth: true });
    const other = await createSession(user.id, "Mozilla/5.0 (X11; Linux x86_64) Firefox/130.0");
    const response = await listSessions(request("/api/account/sessions", "GET", current.token), undefined);

    expect(response.status).toBe(200);
    const body = await response.json() as { sessions: Array<Record<string, unknown>> };
    expect(body.sessions).toHaveLength(2);
    const currentItem = body.sessions.find((session) => session.current) as Record<string, unknown>;
    const otherItem = body.sessions.find((session) => !session.current) as Record<string, unknown>;
    expect(currentItem).toMatchObject({ browser: "Chrome on Windows", freshlyAuthenticated: true });
    expect(otherItem).toMatchObject({ browser: "Firefox on Linux", freshlyAuthenticated: false });
    expect(currentItem.handle).toMatch(/^[a-f0-9]{24}$/);
    expect(Date.parse(String(currentItem.createdAt))).not.toBeNaN();
    expect(Date.parse(String(currentItem.lastUsedAt))).not.toBeNaN();
    expect(currentItem).toHaveProperty("expiresAt", current.expiresAt.toISOString());

    const stored = await ctx.db.select({ id: schema.sessions.id }).from(schema.sessions).where(eq(schema.sessions.userId, user.id));
    const serialized = JSON.stringify(body);
    for (const session of stored) expect(serialized).not.toContain(session.id);
    expect(serialized).not.toContain("Mozilla/5.0");
    expect(serialized).not.toContain(current.token);
    expect(serialized).not.toContain(other.token);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await userForSessionToken(String(currentItem.handle))).toBeNull();
    expect(await userForSessionToken(current.token)).not.toBeNull();
    expect(await userForSessionToken(other.token)).not.toBeNull();
  });

  it("answers the same 404 for another user's session handle and an unknown handle", async () => {
    const ownSession = await createSession(user.id);
    const otherUser = await upsertUser({ id: "other-session-owner", name: "Other", email: null, slackId: null });
    const foreignSession = await createSession(otherUser.id);
    vi.mocked(authed).mockResolvedValue(otherUser);
    const listed = await listSessions(request("/api/account/sessions", "GET", foreignSession.token), undefined);
    const foreignHandle = (await listed.json() as { sessions: Array<{ handle: string }> }).sessions[0].handle;

    vi.mocked(authed).mockResolvedValue(user);
    const foreign = await revokeSession(request(`/api/account/sessions/${foreignHandle}`, "DELETE", ownSession.token), {
      params: Promise.resolve({ id: foreignHandle }),
    });
    const unknownHandle = "a".repeat(24);
    const unknown = await revokeSession(request(`/api/account/sessions/${unknownHandle}`, "DELETE", ownSession.token), {
      params: Promise.resolve({ id: unknownHandle }),
    });

    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await foreign.text()).toBe(await unknown.text());
    expect(await userForSessionToken(foreignSession.token)).not.toBeNull();
  });

  it("revokes one other session, audits it, and leaves the remaining sessions signed in", async () => {
    const current = await createSession(user.id);
    const removed = await createSession(user.id, "Mozilla/5.0 (Macintosh; Intel Mac OS X) Version/17.0 Safari/605.1");
    const preserved = await createSession(user.id, "Mozilla/5.0 (X11; Linux x86_64) Firefox/130.0");
    const listed = await listSessions(request("/api/account/sessions", "GET", current.token), undefined);
    const sessions = (await listed.json() as { sessions: Array<{ handle: string; current: boolean; browser: string }> }).sessions;
    const removedHandle = sessions.find((session) => session.browser === "Safari on macOS")?.handle;
    const response = await revokeSession(request(`/api/account/sessions/${removedHandle}`, "DELETE", current.token), {
      params: Promise.resolve({ id: String(removedHandle) }),
    });

    expect(response.status).toBe(200);
    expect(await userForSessionToken(removed.token)).toBeNull();
    expect(await userForSessionToken(current.token)).not.toBeNull();
    expect(await userForSessionToken(preserved.token)).not.toBeNull();
    const rows = await ctx.db.select().from(schema.auditLog);
    expect(rows.map((row) => row.action)).toContain("account.session_revoke");
  });
});
