import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { and, eq } from "drizzle-orm";
import { createApiToken, SCOPES, type Scope } from "@/server/api-tokens";
import { ENDPOINTS, endpointById } from "@/server/api-v1";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { createProject, updateProject } from "@/server/projects";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";

// The route layer, the services and the database are real; only sign-in, SSH and
// network lookups are replaced, exactly like api-v1-expansion.test.ts.
vi.mock("@/server/auth/current", () => ({
  getCurrentUser: vi.fn(),
  requireUser: vi.fn(),
}));
vi.mock("@/server/servers", async (original) => {
  const real = await original<typeof import("@/server/servers")>();
  return { ...real, withServerSession: vi.fn() };
});
vi.mock("node:dns", async (original) => {
  const real = await original<typeof import("node:dns")>();
  return {
    ...real,
    default: real,
    promises: { ...real.promises, resolveCname: vi.fn(), resolve4: vi.fn() },
  };
});
vi.mock("@/server/app-check", async (original) => {
  const real = await original<typeof import("@/server/app-check")>();
  return { ...real, runAppCheck: vi.fn() };
});

import { getCurrentUser } from "@/server/auth/current";
import { createServer, withServerSession } from "@/server/servers";
import { GET as listSecurityRoute } from "@/app/api/v1/projects/[projectId]/security/route";
import { POST as scanSecurityRoute } from "@/app/api/v1/projects/[projectId]/security/scan/route";

// The credential planted in the start command. It must never appear in a response.
const PLANTED = "Zx9pQ2vR7wK4mT8cN3jXq5bY";
const SECRET_COMMAND = `node server.js --api-key=${PLANTED}`;

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let me: { id: string };
let projectId: string;

const session = { script: vi.fn() };

const issued: string[] = [];
const bodies: string[] = [];

type Handler = (req: NextRequest, c: { params: Promise<Record<string, string>> }) => Promise<Response>;
type Minted = { secret: string; id: string };
const mint = async (scopes: Scope[], userId = me.id): Promise<Minted> => {
  const made = await createApiToken(userId, { name: "t", scopes, expiresInDays: 7 });
  issued.push(made.secret);
  return { secret: made.secret, id: made.token.id };
};
const ALL: Scope[] = [...SCOPES];

const req = (path: string, init: { method?: string; secret?: string | null } = {}) => {
  const headers: Record<string, string> = {};
  if (init.secret) headers.authorization = `Bearer ${init.secret}`;
  return new NextRequest(`http://localhost:3000/api/v1${path}`, { method: init.method ?? "GET", headers });
};
const run = async (h: Handler, request: NextRequest, params: Record<string, string> = {}) => {
  const res = await h(request, { params: Promise.resolve(params) });
  bodies.push(await res.clone().text());
  return res;
};
beforeAll(async () => {
  ctx = await useFreshDb();
  me = await upsertUser({ id: "x1", name: "Sam", email: null, slackId: null });
  const base = { repoUrl: "https://github.com/sam/app.git", runtime: "node" as const };
  const myServerId = (await createServer(me.id, "sam-security")).id;
  // Creating with an unsafe start command exercises the wired refresh: the
  // finding must already exist before anyone calls the scan endpoint.
  projectId = (
    await createProject(me.id, { ...base, serverId: myServerId, name: "App", slug: "app", port: 3000, startCommand: SECRET_COMMAND })
  ).id;
});
afterAll(async () => {
  await ctx.cleanup();
});

beforeEach(async () => {
  await ctx.db.delete(schema.apiTokens);
  rateLimiter().clear();
  session.script.mockReset();
  session.script.mockImplementation(async () => ({ code: 0, stdout: "", stderr: "" }));
  vi.mocked(withServerSession).mockReset();
  vi.mocked(withServerSession).mockImplementation(async (_s, fn) => fn(session as never));
  vi.mocked(getCurrentUser).mockReset();
  vi.mocked(getCurrentUser).mockResolvedValue({ id: me.id, name: "Sam" } as never);
});

describe("list_security_findings", () => {
  it("lists the findings the wired refresh produced, without the credential", async () => {
    const { secret } = await mint(ALL);
    const res = await run(listSecurityRoute, req(`/projects/${projectId}/security`, { secret }), { projectId });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.projectId).toBe(projectId);
    expect(body.scannedAt).toBeTruthy();
    expect(body.findings).toHaveLength(1);
    expect(body.findings[0]).toMatchObject({
      kind: "plaintext_secret",
      severity: "high",
      fingerprint: "startCommand:0",
      status: "open",
    });
    expect(body.findings[0].detail).toContain("startCommand");
    expect(body.findings[0].detail).not.toContain(PLANTED);
    expect(bodies.at(-1)).not.toContain(PLANTED);
  });

});

describe("scan_security_findings", () => {
  it("re-scans on request and audits with the token that made it", async () => {
    const { secret, id } = await mint(ALL);
    const res = await run(scanSecurityRoute, req(`/projects/${projectId}/security/scan`, { method: "POST", secret }), { projectId });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.findings).toHaveLength(1);
    expect(body.scannedAt).toBeTruthy();

    const rows = await ctx.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.userId, me.id), eq(schema.auditLog.action, "security.scan")));
    expect(rows).toHaveLength(1);
    expect(rows[0].target).toBe(projectId);
    const meta = rows[0].meta ? (JSON.parse(rows[0].meta) as Record<string, unknown>) : null;
    expect(meta).toMatchObject({ via: "api", token: id, findings: 1 });
  });

  it("marks findings resolved once the settings stop producing them", async () => {
    await updateProject(me.id, projectId, { startCommand: null });
    const { secret } = await mint(ALL);
    const res = await run(scanSecurityRoute, req(`/projects/${projectId}/security/scan`, { method: "POST", secret }), { projectId });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.findings).toEqual([]);
    expect(body.scannedAt).toBeTruthy();
    const rows = await ctx.db.select().from(schema.configSecurityFindings).where(eq(schema.configSecurityFindings.projectId, projectId));
    expect(rows.every((r) => r.status === "resolved" && r.resolvedAt !== null)).toBe(true);
  });

});

describe("registry", () => {
  it("registers both endpoints so the OpenAPI document and MCP tools include them", () => {
    expect(endpointById("list_security_findings")?.path).toBe("/projects/{projectId}/security");
    expect(endpointById("scan_security_findings")?.path).toBe("/projects/{projectId}/security/scan");
    const paths = new Set(ENDPOINTS.map((e) => e.path));
    expect(paths.has("/projects/{projectId}/security")).toBe(true);
    expect(paths.has("/projects/{projectId}/security/scan")).toBe(true);
  });
});
