import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { upsertUser } from "@/server/auth/session";
import { getCurrentUser } from "@/server/auth/current";
import { schema } from "@/server/db";
import { createProject, revealEnvVar } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import * as route from "@/app/api/projects/[id]/shared-env/route";
import { setSharedEnv, deleteSharedEnv } from "@/server/shared-env";
import { open } from "@/server/crypto";

vi.mock("@/server/auth/current", () => ({ getCurrentUser: vi.fn() }));

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let projectId: string;
let otherProjectId: string;
let ownerId: string;
let otherId: string;

beforeAll(async () => {
  ctx = await useFreshDb();
  const owner = await upsertUser({ id: "shared-env-owner", name: "Owner", email: null, slackId: null });
  const other = await upsertUser({ id: "shared-env-other", name: "Other", email: null, slackId: null });
  ownerId = owner.id;
  otherId = other.id;
  const server = await createServer(owner.id, "shared-env-server");
  const otherServer = await createServer(other.id, "shared-env-other-server");
  projectId = (await createProject(owner.id, { repoUrl: "https://github.com/a/b", runtime: "node", startCommand: "node server.js", serverId: server.id, name: "Shared", port: 3500 })).id;
  otherProjectId = (await createProject(other.id, { repoUrl: "https://github.com/a/c", runtime: "node", startCommand: "node server.js", serverId: otherServer.id, name: "Other", port: 3501 })).id;
});

afterAll(async () => ctx.cleanup());
beforeEach(async () => {
  await ctx.db.delete(schema.envVars);
  vi.mocked(getCurrentUser).mockResolvedValue(null);
});

const request = (method: string, url: string, body?: unknown) => new NextRequest(url, {
  method,
  headers: body === undefined ? undefined : { "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const routeCtx = (id: string) => ({ params: Promise.resolve({ id }) });

describe("shared project environment variables", () => {
  it("encrypts values at rest and keeps each environment apart", async () => {
    await setSharedEnv(ownerId, projectId, "production", "API_TOKEN", "only-owner-value");
    await setSharedEnv(ownerId, projectId, "preview", "API_TOKEN", "preview-value");
    const rows = await ctx.db.select().from(schema.envVars).where(eq(schema.envVars.projectId, projectId));
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.valueEnc)).not.toContain("only-owner-value");
    expect(rows[0].valueEnc).toMatch(/^v1\./);
    expect(await revealEnvVar(projectId, "API_TOKEN", "production")).toBe("only-owner-value");
    expect(() => open(rows[0].valueEnc, "wrong-context")).toThrow();
  });

  it("refuses non-owners and invalid environment names", async () => {
    await expect(setSharedEnv(otherId, projectId, "production", "A", "b")).rejects.toMatchObject({ status: 404 });
    await expect(setSharedEnv(ownerId, projectId, "staging" as never, "A", "b")).rejects.toMatchObject({ status: 400 });
  });

  it("deletes only the selected environment value", async () => {
    await setSharedEnv(ownerId, projectId, "production", "API_TOKEN", "prod");
    await setSharedEnv(ownerId, projectId, "preview", "API_TOKEN", "preview");
    await deleteSharedEnv(ownerId, projectId, "production", "API_TOKEN");
    expect(await revealEnvVar(projectId, "API_TOKEN", "production")).toBeNull();
    expect(await revealEnvVar(projectId, "API_TOKEN", "preview")).toBe("preview");
    await expect(deleteSharedEnv(ownerId, projectId, "production", "API_TOKEN")).rejects.toMatchObject({ status: 404 });
  });

  it("exposes owner-only set and delete routes, and no route that reads values back", async () => {
    expect("GET" in route).toBe(false);
    const post = () => route.POST(request("POST", "http://localhost/api", { environment: "production", key: "ROUTE_KEY", value: "route-secret" }), routeCtx(projectId));
    const remove = () => route.DELETE(request("DELETE", "http://localhost/api?environment=production&key=ROUTE_KEY"), routeCtx(projectId));
    vi.mocked(getCurrentUser).mockResolvedValue({ id: ownerId, name: "Owner", email: null, hackClubId: ownerId } as never);
    expect((await post()).status).toBe(201);
    vi.mocked(getCurrentUser).mockResolvedValue({ id: otherId, name: "Other", email: null, hackClubId: otherId } as never);
    expect((await remove()).status).toBe(404);
    vi.mocked(getCurrentUser).mockResolvedValue({ id: ownerId, name: "Owner", email: null, hackClubId: ownerId } as never);
    expect((await remove()).status).toBe(200);
  });
});
