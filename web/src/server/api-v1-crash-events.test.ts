import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { createApiToken, SCOPES, type Scope } from "@/server/api-tokens";
import { upsertUser } from "@/server/auth/session";
import { crashGroupKey, normalizeErrorLine } from "@/server/crash-events";
import { newId } from "@/server/crypto";
import { schema } from "@/server/db";
import { type CrashEventRow } from "@/server/db/schema";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";

// The route layer, the services and the database are real. Sign-in is replaced only so we
// can prove it is never consulted: these endpoints answer access tokens only.
vi.mock("@/server/auth/current", () => ({
  getCurrentUser: vi.fn(),
  requireUser: vi.fn(),
}));

import { getCurrentUser } from "@/server/auth/current";
import { GET as listRoute } from "@/app/api/v1/projects/[projectId]/crash-events/route";
import { GET as getRoute } from "@/app/api/v1/projects/[projectId]/crash-events/[groupId]/route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let me: { id: string };
let other: { id: string };
let myProjectId: string;
let theirProjectId: string;
let oomId: string;
let exitId: string;

type Minted = { secret: string };
const mint = async (scopes: Scope[], userId = me.id): Promise<Minted> => {
  const made = await createApiToken(userId, { name: "t", scopes, expiresInDays: 7 });
  return { secret: made.secret };
};
const ALL: Scope[] = [...SCOPES];

const req = (path: string, secret?: string | null) =>
  new NextRequest(`http://localhost:3000/api/v1${path}`, {
    method: "GET",
    headers: secret ? { authorization: `Bearer ${secret}` } : {},
  });
type Handler = (req: NextRequest, c: { params: Promise<Record<string, string>> }) => Promise<Response>;
const run = async (h: Handler, path: string, params: Record<string, string>, secret?: string | null) => {
  const res = await h(req(path, secret), { params: Promise.resolve(params) });
  return { res, body: await res.json() };
};
const errorOf = (body: { error?: { code: string; message: string } }) => body.error ?? { code: "", message: "" };

beforeAll(async () => {
  ctx = await useFreshDb();
  me = await upsertUser({ id: "c1", name: "Sam", email: null, slackId: null });
  other = await upsertUser({ id: "c2", name: "Kim", email: null, slackId: null });
  const insert = async (userId: string, slug: string) => {
    const server = (
      await ctx.db
        .insert(schema.servers)
        .values({
          id: newId(),
          userId,
          nestUsername: slug,
          host: "nest.test",
          publicKey: "key",
          privateKeyEnc: "sealed",
          keyFingerprint: "fp",
          createdAt: new Date(),
        })
        .returning()
    )[0];
    return (
      await ctx.db
        .insert(schema.projects)
        .values({
          id: newId(),
          userId,
          serverId: server.id,
          slug,
          name: slug,
          repoUrl: `https://github.com/${slug}/${slug}.git`,
          runtime: "node",
          port: 3000,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning()
    )[0].id;
  };
  myProjectId = await insert(me.id, "app");
  theirProjectId = await insert(other.id, "theirs");

  const row = (over: Partial<CrashEventRow>): CrashEventRow => ({
    id: newId(),
    projectId: myProjectId,
    groupKey: crashGroupKey("oom_kill", normalizeErrorLine("Out of memory: Killed process 4321 (node)")),
    kind: "oom_kill",
    result: "oom-kill",
    exitCode: null,
    exitSignal: 9,
    signature: normalizeErrorLine("Out of memory: Killed process 4321 (node)"),
    output: "2026-12-01T10:00:03+0000 Out of memory: Killed process 4321 (node)\n2026-12-01T10:00:03+0000 egg-app.service: Failed with result 'oom-kill'.",
    outputTruncated: false,
    restarts: 3,
    releaseId: null,
    count: 7,
    firstSeenAt: new Date("2026-11-28T09:00:00Z"),
    lastSeenAt: new Date("2026-12-01T10:00:03Z"),
    updatedAt: new Date("2026-12-01T10:00:03Z"),
    ...over,
  });
  const oom = row({});
  const exit = row({
    id: newId(),
    kind: "exit_code",
    result: "exit-code",
    exitSignal: null,
    exitCode: 1,
    signature: normalizeErrorLine("Error: Cannot find module 'left-pad'"),
    groupKey: crashGroupKey("exit_code", normalizeErrorLine("Error: Cannot find module 'left-pad'")),
    count: 2,
    restarts: 5,
    lastSeenAt: new Date("2026-12-02T12:00:00Z"),
    updatedAt: new Date("2026-12-02T12:00:00Z"),
  });
  oomId = oom.id;
  exitId = exit.id;
  await ctx.db.insert(schema.crashEvents).values([oom, exit]);
});
afterAll(async () => {
  await ctx.cleanup();
});

beforeEach(async () => {
  await ctx.db.delete(schema.apiTokens);
  rateLimiter().clear();
  vi.mocked(getCurrentUser).mockReset();
});

describe("list_crash_events", () => {
  it("answers 401 without a token and never consults the browser session", async () => {
    const { res } = await run(listRoute, `/projects/${myProjectId}/crash-events`, { projectId: myProjectId }, null);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    expect(getCurrentUser).not.toHaveBeenCalled();
  });

  it("answers 403 naming logs:read when the token lacks it", async () => {
    const { res, body } = await run(
      listRoute,
      `/projects/${myProjectId}/crash-events`,
      { projectId: myProjectId },
      (await mint(ALL.filter((s) => s !== "logs:read"))).secret
    );
    expect(res.status).toBe(403);
    expect(errorOf(body)).toMatchObject({ code: "forbidden" });
    expect(errorOf(body).message).toContain("logs:read");
  });

  it("answers 404 for another user's project", async () => {
    const { res, body } = await run(
      listRoute,
      `/projects/${theirProjectId}/crash-events`,
      { projectId: theirProjectId },
      (await mint(ALL)).secret
    );
    expect(res.status).toBe(404);
    expect(errorOf(body).code).toBe("not_found");
  });

  it("lists the owner's crash groups, most recently seen first", async () => {
    const { res, body } = await run(
      listRoute,
      `/projects/${myProjectId}/crash-events`,
      { projectId: myProjectId },
      (await mint(ALL)).secret
    );
    expect(res.status).toBe(200);
    expect(body.projectId).toBe(myProjectId);
    const events = body.crashEvents as Array<Record<string, unknown>>;
    expect(events.map((e) => e.id)).toEqual([exitId, oomId]);
    expect(events[0]).toMatchObject({
      kind: "exit_code",
      result: "exit-code",
      exitCode: 1,
      exitSignal: null,
      count: 2,
      restarts: 5,
      outputTruncated: false,
    });
    expect(Array.isArray(events[0].output)).toBe(true);
    expect((events[0].output as string[]).length).toBeGreaterThan(0);
    expect(events[0].lastSeenAt).toBe(new Date("2026-12-02T12:00:00Z").toISOString());
    expect(events[1]).toMatchObject({ kind: "oom_kill", exitSignal: 9, count: 7 });
  });

  it("refuses a limit out of range", async () => {
    const secret = (await mint(ALL)).secret;
    const bad = await run(listRoute, `/projects/${myProjectId}/crash-events?limit=0`, { projectId: myProjectId }, secret);
    expect(bad.res.status).toBe(400);
    const high = await run(listRoute, `/projects/${myProjectId}/crash-events?limit=101`, { projectId: myProjectId }, secret);
    expect(high.res.status).toBe(400);
  });
});

describe("get_crash_event", () => {
  it("answers 401 without a token", async () => {
    const { res } = await run(getRoute, `/projects/${myProjectId}/crash-events/${oomId}`, { projectId: myProjectId, groupId: oomId }, null);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    expect(getCurrentUser).not.toHaveBeenCalled();
  });

  it("answers 403 without the scope", async () => {
    const { res } = await run(
      getRoute,
      `/projects/${myProjectId}/crash-events/${oomId}`,
      { projectId: myProjectId, groupId: oomId },
      (await mint(["projects:read"])).secret
    );
    expect(res.status).toBe(403);
  });

  it("answers 404 for another user's project and for an unknown group", async () => {
    const secret = (await mint(ALL)).secret;
    const foreign = await run(
      getRoute,
      `/projects/${theirProjectId}/crash-events/${oomId}`,
      { projectId: theirProjectId, groupId: oomId },
      secret
    );
    expect(foreign.res.status).toBe(404);
    const ghost = await run(getRoute, `/projects/${myProjectId}/crash-events/no-such-id`, { projectId: myProjectId, groupId: "no-such-id" }, secret);
    expect(ghost.res.status).toBe(404);
    expect(errorOf(ghost.body).code).toBe("not_found");
  });

  it("returns the full group to its owner", async () => {
    const { res, body } = await run(
      getRoute,
      `/projects/${myProjectId}/crash-events/${oomId}`,
      { projectId: myProjectId, groupId: oomId },
      (await mint(ALL)).secret
    );
    expect(res.status).toBe(200);
    expect(body.crashEvent).toMatchObject({
      id: oomId,
      projectId: myProjectId,
      kind: "oom_kill",
      result: "oom-kill",
      exitSignal: 9,
      count: 7,
      outputTruncated: false,
    });
    const output = body.crashEvent.output as string[];
    expect(output).toHaveLength(2);
    expect(output[1]).toContain("Failed with result 'oom-kill'");
    expect(body.crashEvent.firstSeenAt).toBe(new Date("2026-11-28T09:00:00Z").toISOString());
  });
});
