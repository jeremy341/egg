import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as inviteRoute } from "@/app/api/admin/signup-invites/route";
import { DELETE as revokeRoute } from "@/app/api/admin/signup-invites/[id]/route";
import { GET as readSignups, PUT as writeSignups } from "@/app/api/admin/signups/route";
import { GET as readSmtp, PUT as writeSmtp } from "@/app/api/admin/smtp/route";
import { POST as testSmtp } from "@/app/api/admin/smtp/test/route";
import { getCurrentUser } from "@/server/auth/current";
import { createSession, upsertUser, type SessionUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";

vi.mock("@/server/auth/current", () => ({ getCurrentUser: vi.fn(), requireUser: vi.fn() }));

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let admin: SessionUser;
let other: SessionUser;
const sessions = { fresh: "", stale: "", other: "" };
const PASSWORD = "very-secret-smtp-password";
// Port 1 on this machine: nothing listens, so a test send fails without leaving the host.
const server = { host: "127.0.0.1", port: 1, username: "egg", password: PASSWORD, fromAddress: "egg@example.com", secure: true };

beforeAll(async () => {
  ctx = await useFreshDb();
  admin = await upsertUser({ id: "sm-admin", name: "Admin", email: null, slackId: null });
  other = await upsertUser({ id: "sm-other", name: "Other", email: null, slackId: null });
  await ctx.db.insert(schema.instanceAdmins).values({ userId: admin.id, grantedBy: admin.id, grantedAt: new Date() });
  sessions.fresh = (await createSession(admin.id, null, undefined, { freshAuth: true })).token;
  sessions.stale = (await createSession(admin.id)).token;
  sessions.other = (await createSession(other.id, null, undefined, { freshAuth: true })).token;
});
afterAll(async () => {
  await ctx.cleanup();
});
beforeEach(async () => {
  rateLimiter().clear();
  await ctx.db.delete(schema.rateLimitHits);
  vi.mocked(getCurrentUser).mockResolvedValue(admin);
});

const request = (method: string, session: string, body?: unknown, headers: Record<string, string> = {}) =>
  new NextRequest("http://localhost:3000/api/admin", {
    method,
    headers: { "content-type": "application/json", cookie: `egg_session=${session}`, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const changes: [string, (session: string, headers?: Record<string, string>) => Promise<Response>][] = [
  ["save the mail server", (s, h) => writeSmtp(request("PUT", s, server, h), undefined)],
  ["send a test email", (s, h) => testSmtp(request("POST", s, { to: "a@example.com" }, h), undefined)],
  ["switch sign-ups", (s, h) => writeSignups(request("PUT", s, { open: false }, h), undefined)],
  ["create an invitation", (s, h) => inviteRoute(request("POST", s, { email: "a@example.com" }, h), undefined)],
  ["revoke an invitation", (s, h) => revokeRoute(request("DELETE", s, undefined, h), { params: Promise.resolve({ id: "x" }) })],
];

describe("sign-up and mail administration routes", () => {
  it.each(changes)("refuses to %s without administration, a fresh sign-in or the same origin", async (_name, send) => {
    const code = async (res: Response) => [res.status, (await res.json()).error.code];
    expect(await code(await send(sessions.stale))).toEqual([403, "reauth_required"]);
    expect(await code(await send(sessions.fresh, { origin: "https://elsewhere.example" }))).toEqual([403, "csrf"]);
    vi.mocked(getCurrentUser).mockResolvedValue(other);
    expect(await code(await send(sessions.other))).toEqual([403, "forbidden"]);
    expect(await ctx.db.select().from(schema.smtpSettings)).toHaveLength(0);
    expect(await ctx.db.select().from(schema.instanceFlags)).toHaveLength(0);
    expect(await ctx.db.select().from(schema.signupInvites)).toHaveLength(0);
  });

  it("refuses to read for anyone who is not an administrator", async () => {
    vi.mocked(getCurrentUser).mockResolvedValue(other);
    expect((await readSmtp(request("GET", sessions.other), undefined)).status).toBe(403);
    expect((await readSignups(request("GET", sessions.other), undefined)).status).toBe(403);
  });

  it("never returns or audits the password, and a failed test does not say why the port did not answer", async () => {
    const saved = await (await writeSmtp(request("PUT", sessions.fresh, server), undefined)).text();
    const read = await (await readSmtp(request("GET", sessions.fresh), undefined)).text();
    for (const text of [saved, read]) expect(text).not.toContain(PASSWORD);
    expect(JSON.parse(read).settings.hasPassword).toBe(true);

    const failed = await testSmtp(request("POST", sessions.fresh, { to: "a@example.com" }), undefined);
    expect(failed.status).toBe(400);
    expect((await failed.json()).error.message).toContain("could not talk to a mail server");

    const rows = await ctx.db.select().from(schema.auditLog);
    expect(rows.map((row) => row.action)).toEqual(expect.arrayContaining(["smtp.update", "smtp.test"]));
    expect(JSON.stringify(rows)).not.toContain(PASSWORD);
  });
});
