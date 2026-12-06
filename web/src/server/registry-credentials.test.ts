import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { createApiToken, SCOPES, type Scope } from "@/server/api-tokens";
import { open } from "@/server/crypto";
import { schema } from "@/server/db";
import { upsertUser } from "@/server/auth/session";
import { createProject, setEnvVar } from "@/server/projects";
import {
  MAX_REGISTRY_CREDENTIALS,
  deleteRegistryCredentialForUser,
  listRegistryCredentialsForUser,
  registryAuthKey,
  registryCredentialsForDeploy,
  registryDockerConfigJson,
  setRegistryCredentialForUser,
} from "@/server/registry-credentials";
import { rateLimiter } from "@/server/rate-limit";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

// The token path is the only way into these endpoints; sign-in is replaced so it is never consulted.
vi.mock("@/server/auth/current", () => ({
  getCurrentUser: vi.fn(),
  requireUser: vi.fn(),
}));

import { GET as listCredentialsRoute } from "@/app/api/v1/projects/[projectId]/registry-credentials/route";
import {
  DELETE as deleteCredentialRoute,
  PUT as setCredentialRoute,
} from "@/app/api/v1/projects/[projectId]/registry-credentials/[registry]/route";
import { GET as exportEnvRoute } from "@/app/api/v1/projects/[projectId]/env/export/route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let owner: Awaited<ReturnType<typeof upsertUser>>;
let stranger: Awaited<ReturnType<typeof upsertUser>>;
let project: Awaited<ReturnType<typeof createProject>>;

const REGISTRY_SECRET = "ghp_registry-secret-9f2c81d4a6b3e7d5c1a9";
const ENV_SECRET = "api-key-real-value-7f3a9c1d2e4b6a8c";
const ALL: Scope[] = [...SCOPES];

/** Every response body the API tests produce, swept for secrets at the end. */
const bodies: string[] = [];

const mint = async (userId: string, scopes: Scope[]) =>
  (await createApiToken(userId, { name: "t", scopes, expiresInDays: 7 })).secret;

const req = (method: string, path: string, secret: string | null, body?: unknown) =>
  new NextRequest(`http://localhost:3000/api/v1${path}`, {
    method,
    headers: {
      ...(secret ? { authorization: `Bearer ${secret}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

type Handler = (req: NextRequest, c: { params: Promise<Record<string, string>> }) => Promise<Response>;
const run = async (h: Handler, request: NextRequest, params: Record<string, string>) => {
  const res = await h(request, { params: Promise.resolve(params) });
  bodies.push(await res.clone().text());
  return res;
};
const errorOf = async (res: Response) => {
  const body = await res.json();
  return { status: res.status, code: body.error?.code as string };
};

beforeAll(async () => {
  ctx = await useFreshDb();
  owner = await upsertUser({ id: "registry-owner", name: "Owner", email: null, slackId: null });
  stranger = await upsertUser({ id: "registry-stranger", name: "Stranger", email: null, slackId: null });
  const server = await createServer(owner.id, "registry-nest");
  project = await createProject(owner.id, {
    serverId: server.id,
    name: "Registry",
    repoUrl: "https://github.com/example/registry",
    runtime: "node",
    port: 4321,
  });
  await setEnvVar(owner.id, project.id, { key: "API_KEY", value: ENV_SECRET, target: "production" });
});
afterAll(async () => ctx.cleanup());

beforeEach(async () => {
  // Each test mints its own tokens; start from none so the per-user cap is never hit.
  await ctx.db.delete(schema.apiTokens);
  rateLimiter().clear();
});

describe("registry credential service", () => {
  it("seals the secret away and opens it back only for the deploy worker", async () => {
    await setRegistryCredentialForUser(owner.id, project.id, { registry: "ghcr.io", username: "owl", secret: REGISTRY_SECRET });
    const rows = await ctx.db.select().from(schema.projectRegistryCredentials).where(eq(schema.projectRegistryCredentials.projectId, project.id));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(REGISTRY_SECRET);
    expect(await registryCredentialsForDeploy(project.id)).toEqual([{ registry: "ghcr.io", username: "owl", secret: REGISTRY_SECRET }]);
    // The sealed value is bound to this row: a different registry or the env-variable context cannot open it.
    expect(() => open(rows[0].secretEnc, `registry:${project.id}:registry.example.com`)).toThrow();
    expect(() => open(rows[0].secretEnc, `env:${project.id}:API_KEY:production`)).toThrow();
  });

  it("writes Docker's config with Docker Hub under Docker's own key", () => {
    expect(registryAuthKey("docker.io")).toBe("https://index.docker.io/v1/");
    expect(registryAuthKey("index.docker.io")).toBe("https://index.docker.io/v1/");
    expect(registryAuthKey("registry-1.docker.io")).toBe("https://index.docker.io/v1/");
    expect(registryAuthKey("GHCR.IO")).toBe("ghcr.io");
    expect(registryAuthKey("registry.example.com:5000")).toBe("registry.example.com:5000");
    const config = registryDockerConfigJson([
      { registry: "docker.io", username: "owl", secret: REGISTRY_SECRET },
      { registry: "ghcr.io", username: "hen", secret: "token-2" },
    ]);
    const parsed = JSON.parse(config) as { auths: Record<string, { auth: string }> };
    expect(Object.keys(parsed.auths).sort()).toEqual(["ghcr.io", "https://index.docker.io/v1/"]);
    expect(parsed.auths["https://index.docker.io/v1/"].auth).toBe(Buffer.from(`owl:${REGISTRY_SECRET}`, "utf8").toString("base64"));
    expect(parsed.auths["ghcr.io"].auth).toBe(Buffer.from("hen:token-2", "utf8").toString("base64"));
    expect(config).not.toContain(REGISTRY_SECRET);
  });

  it("replaces a host's credential in place instead of adding a row", async () => {
    await setRegistryCredentialForUser(owner.id, project.id, { registry: "registry.example.com:5000", username: "owl", secret: "old-secret" });
    const saved = await setRegistryCredentialForUser(owner.id, project.id, {
      registry: "REGISTRY.example.com:5000",
      username: "hen",
      secret: "new-secret",
    });
    expect(saved.registry).toBe("registry.example.com:5000");
    const rows = await ctx.db.select().from(schema.projectRegistryCredentials).where(eq(schema.projectRegistryCredentials.projectId, project.id));
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.registry === "registry.example.com:5000")?.username).toBe("hen");
    expect(await registryCredentialsForDeploy(project.id)).toEqual(
      expect.arrayContaining([expect.objectContaining({ registry: "registry.example.com:5000", secret: "new-secret" })])
    );
    // The list view has no secret field at all.
    const listed = await listRegistryCredentialsForUser(owner.id, project.id);
    expect(JSON.stringify(listed)).not.toContain("new-secret");
    expect(listed[0]).not.toHaveProperty("secret");
    expect(listed[0]).not.toHaveProperty("secretEnc");
  });

  it("caps the project at ten credentials but still replaces one at the cap", async () => {
    await ctx.db.delete(schema.projectRegistryCredentials).where(eq(schema.projectRegistryCredentials.projectId, project.id));
    for (let i = 0; i < MAX_REGISTRY_CREDENTIALS; i++) {
      await setRegistryCredentialForUser(owner.id, project.id, { registry: `reg${i}.example.com`, username: "owl", secret: "s" });
    }
    await expect(
      setRegistryCredentialForUser(owner.id, project.id, { registry: "reg11.example.com", username: "owl", secret: "s" })
    ).rejects.toMatchObject({ status: 400, code: "limit" });
    await expect(
      setRegistryCredentialForUser(owner.id, project.id, { registry: "reg0.example.com", username: "hen", secret: "s2" })
    ).resolves.toMatchObject({ registry: "reg0.example.com", username: "hen" });
  });

  it("answers 404 for a stranger on every operation and for a missing host on delete", async () => {
    await expect(
      setRegistryCredentialForUser(stranger.id, project.id, { registry: "ghcr.io", username: "x", secret: "s" })
    ).rejects.toMatchObject({ status: 404 });
    await expect(listRegistryCredentialsForUser(stranger.id, project.id)).rejects.toMatchObject({ status: 404 });
    await expect(deleteRegistryCredentialForUser(stranger.id, project.id, "ghcr.io")).rejects.toMatchObject({ status: 404 });
    await expect(deleteRegistryCredentialForUser(owner.id, project.id, "absent.example.com")).rejects.toMatchObject({ status: 404 });
  });

  it("removes one host's credential and leaves the rest", async () => {
    await ctx.db.delete(schema.projectRegistryCredentials).where(eq(schema.projectRegistryCredentials.projectId, project.id));
    await setRegistryCredentialForUser(owner.id, project.id, { registry: "ghcr.io", username: "owl", secret: REGISTRY_SECRET });
    await setRegistryCredentialForUser(owner.id, project.id, { registry: "quay.io", username: "hen", secret: "quay-token" });
    expect(await deleteRegistryCredentialForUser(owner.id, project.id, "ghcr.io")).toEqual({ deleted: true });
    expect(await registryCredentialsForDeploy(project.id)).toEqual([{ registry: "quay.io", username: "hen", secret: "quay-token" }]);
    expect(await deleteRegistryCredentialForUser(owner.id, project.id, "quay.io")).toEqual({ deleted: true });
    expect(await registryCredentialsForDeploy(project.id)).toEqual([]);
  });
});

describe("the registry credential and env export endpoints", () => {
  it("stores, lists and removes a credential over the API without ever echoing the secret", async () => {
    const all = await mint(owner.id, ALL);
    const res = await run(
      setCredentialRoute,
      req("PUT", `/projects/${project.id}/registry-credentials/ghcr.io`, all, { username: "owl", secret: REGISTRY_SECRET }),
      { projectId: project.id, registry: "ghcr.io" }
    );
    expect(res.status).toBe(200);
    const saved = await res.json();
    expect(saved.credential).toMatchObject({ registry: "ghcr.io", username: "owl" });
    expect(JSON.stringify(saved)).not.toContain(REGISTRY_SECRET);
    expect(saved.credential.secret).toBeUndefined();
    expect(saved.credential.secretEnc).toBeUndefined();

    const listed = await run(listCredentialsRoute, req("GET", `/projects/${project.id}/registry-credentials`, all), { projectId: project.id });
    expect(listed.status).toBe(200);
    const list = await listed.json();
    expect(list.credentials).toEqual([expect.objectContaining({ registry: "ghcr.io", username: "owl" })]);
    expect(JSON.stringify(list)).not.toContain(REGISTRY_SECRET);

    const removed = await run(
      deleteCredentialRoute,
      req("DELETE", `/projects/${project.id}/registry-credentials/ghcr.io`, all),
      { projectId: project.id, registry: "ghcr.io" }
    );
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ deleted: true, registry: "ghcr.io" });
    const again = await run(
      deleteCredentialRoute,
      req("DELETE", `/projects/${project.id}/registry-credentials/ghcr.io`, all),
      { projectId: project.id, registry: "ghcr.io" }
    );
    expect(await errorOf(again)).toMatchObject({ status: 404 });
  });

  it("checks the scope first, then ownership", async () => {
    const narrow = await mint(owner.id, ["projects:read"]);
    const scopeBlocked = await run(
      setCredentialRoute,
      req("PUT", `/projects/${project.id}/registry-credentials/ghcr.io`, narrow, { username: "owl", secret: "s" }),
      { projectId: project.id, registry: "ghcr.io" }
    );
    expect(await errorOf(scopeBlocked)).toMatchObject({ status: 403, code: "forbidden" });
    const foreign = await run(
      listCredentialsRoute,
      req("GET", `/projects/${project.id}/registry-credentials`, await mint(stranger.id, ALL)),
      { projectId: project.id }
    );
    expect(await errorOf(foreign)).toMatchObject({ status: 404 });
  });

  it("exports variable names as placeholders and never the real values", async () => {
    const envToken = await mint(owner.id, ["env:read", "projects:read"]);
    const res = await run(exportEnvRoute, req("GET", `/projects/${project.id}/env/export`, envToken), { projectId: project.id });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.env).toEqual([{ key: "API_KEY", target: "production", value: "__PLACEHOLDER__" }]);
    const noScope = await run(
      exportEnvRoute,
      req("GET", `/projects/${project.id}/env/export`, await mint(owner.id, ["projects:read"])),
      { projectId: project.id }
    );
    expect(await errorOf(noScope)).toMatchObject({ status: 403, code: "forbidden" });
    const foreign = await run(
      exportEnvRoute,
      req("GET", `/projects/${project.id}/env/export`, await mint(stranger.id, ALL)),
      { projectId: project.id }
    );
    expect(await errorOf(foreign)).toMatchObject({ status: 404 });
  });

  it("keeps every secret out of every response body", () => {
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      expect(body).not.toContain(REGISTRY_SECRET);
      expect(body).not.toContain(ENV_SECRET);
    }
  });
});
