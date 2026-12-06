import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { createApiToken, createTokenInput, listApiTokens, principalFor } from "@/server/api-tokens";
import { upsertUser } from "@/server/auth/session";
import { newId } from "@/server/crypto";
import { schema } from "@/server/db";
import { createProject, deployBranch } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import { rateLimiter } from "@/server/rate-limit";

import { GET as listProjects } from "@/app/api/v1/projects/route";
import { GET as getProject } from "@/app/api/v1/projects/[projectId]/route";
import { GET as getDeployment } from "@/app/api/v1/deployments/[deploymentId]/route";
import { GET as listDomains } from "@/app/api/v1/domains/route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let owner: { id: string };
let other: { id: string };
let ownerProjectId: string;
let unlistedProjectId: string;
let foreignProjectId: string;
let ownerDeploymentId: string;
let unlistedDeploymentId: string;
let foreignDeploymentId: string;

type Handler = (req: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

const request = (path: string, secret: string) =>
  new NextRequest(`http://localhost:3000/api/v1${path}`, {
    headers: { authorization: `Bearer ${secret}` },
  });
const run = (handler: Handler, path: string, secret: string, params: Record<string, string> = {}) =>
  handler(request(path, secret), { params: Promise.resolve(params) });
const errorBody = async (response: Response) => response.json();
const makeToken = (userId: string, projectIds?: string[]) =>
  createApiToken(userId, { name: "scoping test", scopes: ["projects:read", "deployments:read", "domains:read"], projectIds });

beforeAll(async () => {
  ctx = await useFreshDb();
  owner = await upsertUser({ id: "scope-owner", name: "Owner", email: null, slackId: null });
  other = await upsertUser({ id: "scope-other", name: "Other", email: null, slackId: null });

  const ownerServerId = (await createServer(owner.id, "scope-owner-server")).id;
  const otherServerId = (await createServer(other.id, "scope-other-server")).id;
  const projectInput = { repoUrl: "https://github.com/example/app.git", runtime: "node" as const };
  ownerProjectId = (
    await createProject(owner.id, { ...projectInput, serverId: ownerServerId, name: "Allowed", slug: "allowed", port: 3100 })
  ).id;
  unlistedProjectId = (
    await createProject(owner.id, { ...projectInput, serverId: ownerServerId, name: "Unlisted", slug: "unlisted", port: 3101 })
  ).id;
  foreignProjectId = (
    await createProject(other.id, { ...projectInput, serverId: otherServerId, name: "Foreign", slug: "foreign", port: 3102 })
  ).id;

  ownerDeploymentId = (await deployBranch(owner.id, ownerProjectId)).id;
  unlistedDeploymentId = (await deployBranch(owner.id, unlistedProjectId)).id;
  foreignDeploymentId = (await deployBranch(other.id, foreignProjectId)).id;

  const now = new Date();
  await ctx.db.insert(schema.domains).values([
    { id: newId(), userId: owner.id, serverId: ownerServerId, projectId: ownerProjectId, domain: "allowed.example.com", port: 3100, status: "valid", createdAt: now, updatedAt: now },
    { id: newId(), userId: owner.id, serverId: ownerServerId, projectId: unlistedProjectId, domain: "unlisted.example.com", port: 3101, status: "pending", createdAt: now, updatedAt: now },
  ]);
});

afterAll(async () => {
  await ctx.cleanup();
});

beforeEach(async () => {
  await ctx.db.delete(schema.apiTokens);
  rateLimiter().clear();
});

describe("project-scoped API tokens", () => {
  it("deduplicates selected project IDs in creation, summaries, and authentication", async () => {
    const made = await makeToken(owner.id, [ownerProjectId, ownerProjectId]);

    expect(made.token.projectIds).toEqual([ownerProjectId]);
    expect((await listApiTokens(owner.id))[0].projectIds).toEqual([ownerProjectId]);
    expect(await principalFor(made.secret)).toMatchObject({ projectIds: [ownerProjectId] });
  });

  it("rejects foreign and unknown projects and caps a selection at 50", async () => {
    await expect(makeToken(owner.id, [foreignProjectId])).rejects.toMatchObject({ status: 400 });
    await expect(makeToken(owner.id, ["missing-project"])).rejects.toMatchObject({ status: 400 });

    const tooMany = createTokenInput.safeParse({
      name: "too many",
      scopes: ["projects:read"],
      projectIds: Array.from({ length: 51 }, (_, index) => `project-${index}`),
    });
    expect(tooMany.success).toBe(false);
  });

  it("filters the project list and hides unlisted projects exactly like foreign projects", async () => {
    const scoped = (await makeToken(owner.id, [ownerProjectId])).secret;
    const listed = await run(listProjects, "/projects", scoped);
    expect(listed.status).toBe(200);
    expect((await listed.json()).projects.map((project: { id: string }) => project.id)).toEqual([ownerProjectId]);

    expect((await run(getProject, `/projects/${ownerProjectId}`, scoped, { projectId: ownerProjectId })).status).toBe(200);
    const unlisted = await run(getProject, `/projects/${unlistedProjectId}`, scoped, { projectId: unlistedProjectId });
    const foreign = await run(getProject, `/projects/${foreignProjectId}`, scoped, { projectId: foreignProjectId });
    expect(unlisted.status).toBe(404);
    expect(await errorBody(unlisted)).toEqual(await errorBody(foreign));

    const domains = await run(listDomains, "/domains", scoped);
    expect((await domains.json()).domains.map((domain: { projectId: string }) => domain.projectId)).toEqual([ownerProjectId]);
  });

  it("applies project scope through deployment IDs and leaves unrestricted tokens unchanged", async () => {
    const scoped = (await makeToken(owner.id, [ownerProjectId])).secret;
    expect((await run(getDeployment, `/deployments/${ownerDeploymentId}`, scoped, { deploymentId: ownerDeploymentId })).status).toBe(200);

    const unlisted = await run(getDeployment, `/deployments/${unlistedDeploymentId}`, scoped, { deploymentId: unlistedDeploymentId });
    const foreign = await run(getDeployment, `/deployments/${foreignDeploymentId}`, scoped, { deploymentId: foreignDeploymentId });
    expect(unlisted.status).toBe(404);
    expect(await errorBody(unlisted)).toEqual(await errorBody(foreign));

    const unrestricted = await makeToken(owner.id);
    expect((await principalFor(unrestricted.secret))?.projectIds).toEqual([]);
    const allProjects = await run(listProjects, "/projects", unrestricted.secret);
    expect((await allProjects.json()).projects.map((project: { id: string }) => project.id).sort()).toEqual(
      [ownerProjectId, unlistedProjectId].sort()
    );
    expect((await run(getProject, `/projects/${unlistedProjectId}`, unrestricted.secret, { projectId: unlistedProjectId })).status).toBe(200);
  });
});
