import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { createApiToken, createTokenInput, listApiTokens, principalFor } from "@/server/api-tokens";
import { upsertUser } from "@/server/auth/session";
import { newId } from "@/server/crypto";
import { schema } from "@/server/db";
import { createProject, deployBranch } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import { createWebhook } from "@/server/webhooks";
import { GET as getWebhookRoute } from "@/app/api/v1/webhooks/[webhookId]/route";
import { createStatusCollection, listStatusCollections } from "@/server/status-collections";
import { rateLimiter } from "@/server/rate-limit";

import { GET as listProjects } from "@/app/api/v1/projects/route";
import { GET as getProject } from "@/app/api/v1/projects/[projectId]/route";
import { GET as getDeployment } from "@/app/api/v1/deployments/[deploymentId]/route";
import { GET as listDomains } from "@/app/api/v1/domains/route";
import { GET as exportDeployments } from "@/app/api/v1/projects/[projectId]/deployments/export/route";
import { POST as createWebhookRoute } from "@/app/api/v1/webhooks/route";
import { GET as find } from "@/app/api/v1/find/route";
import { callEndpoint, endpointById } from "@/server/api-v1";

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

  it("keeps other projects out of paged items, search and the deployment export", async () => {
    const scoped = (await makeToken(owner.id, [ownerProjectId])).secret;
    const listed = await (await run(listProjects, "/projects", scoped)).json();
    expect(listed.items.map((project: { id: string }) => project.id)).toEqual([ownerProjectId]);
    expect(listed.total).toBe(1);

    const domains = await (await run(listDomains, "/domains", scoped)).json();
    expect(domains.items.map((domain: { projectId: string }) => domain.projectId)).toEqual([ownerProjectId]);
    const found = await (await run(find, "/find", scoped)).json();
    expect(found.results.map((project: { id: string }) => project.id)).toEqual([ownerProjectId]);

    const export_ = (id: string) => run(exportDeployments as unknown as Handler, `/projects/${id}/deployments/export`, scoped, { projectId: id });
    expect((await export_(ownerProjectId)).status).toBe(200);
    expect((await export_(unlistedProjectId)).status).toBe(404);
  });

  it("refuses account-wide writes and ids that lead to other projects", async () => {
    const made = await createApiToken(owner.id, {
      name: "scoped writer",
      scopes: ["projects:read", "projects:write", "logs:read", "env:write", "webhooks:write"],
      projectIds: [ownerProjectId],
    });
    const principal = (await principalFor(made.secret))!;
    const call = (id: string, input: Record<string, unknown>) => callEndpoint(principal, endpointById(id)!, input);
    const serverId = (await ctx.db.select().from(schema.servers)).find((row) => row.userId === owner.id)!.id;

    await expect(
      call("create_project", { serverId, name: "Escape", slug: "escape", repoUrl: "https://github.com/example/app.git", runtime: "node", port: 3200 })
    ).rejects.toMatchObject({ status: 403 });
    await expect(call("create_environment", { name: "shared" })).rejects.toMatchObject({ status: 403 });
    await expect(call("delete_service", { serviceId: unlistedProjectId, confirmName: "Unlisted" })).rejects.toMatchObject({ status: 404 });

    const webhook = await createWebhookRoute(
      new NextRequest("http://localhost:3000/api/v1/notification-channels", {
        method: "POST",
        headers: { authorization: `Bearer ${made.secret}`, "content-type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/hook", events: ["deployment.succeeded"] }),
      }),
      { params: Promise.resolve({}) }
    );
    expect(webhook.status).toBe(403);

    const crashId = newId();
    await ctx.db.insert(schema.crashReports).values({
      id: crashId, projectId: unlistedProjectId, releaseId: "r1", reason: "exit", capturedLines: "secret line", createdAt: new Date(),
    });
    await expect(call("get_crash_report", { crashId })).rejects.toMatchObject({ status: 404 });

    // Nothing was created by the refused calls.
    expect((await ctx.db.select().from(schema.projects)).length).toBe(3);
  });

  it("applies project scope where a /deployments route takes a project id", async () => {
    const made = await createApiToken(owner.id, { name: "scoped editor", scopes: ["projects:write"], projectIds: [ownerProjectId] });
    const principal = (await principalFor(made.secret))!;
    const call = (id: string, input: Record<string, unknown>) => callEndpoint(principal, endpointById(id)!, input);
    const unlisted = async () =>
      (await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, unlistedProjectId)))[0];

    await expect(call("rename_deployment", { deploymentId: unlistedProjectId, name: "Taken" })).rejects.toMatchObject({ status: 404 });
    await expect(call("update_deployment_build_config", { deploymentId: unlistedProjectId, buildCommand: "env" })).rejects.toMatchObject({ status: 404 });
    await expect(call("delete_deployment", { deploymentId: unlistedProjectId, confirmName: "Unlisted" })).rejects.toMatchObject({ status: 404 });
    expect(await unlisted()).toMatchObject({ name: "Unlisted" });

    await expect(call("rename_deployment", { deploymentId: ownerProjectId, name: "Allowed" })).resolves.toBeDefined();
  });

  it("does not let a limited token change a status page collection", async () => {
    const collection = await createStatusCollection(owner.id, { name: "Everything", projectIds: [ownerProjectId, unlistedProjectId] });
    const made = await createApiToken(owner.id, { name: "scoped pages", scopes: ["projects:write"], projectIds: [ownerProjectId] });
    const principal = (await principalFor(made.secret))!;

    await expect(
      callEndpoint(principal, endpointById("update_status_collection")!, { id: collection.id, projectIds: [ownerProjectId], published: true })
    ).rejects.toMatchObject({ status: 403 });
    expect((await listStatusCollections(owner.id))[0]).toMatchObject({ published: false, projectIds: [ownerProjectId, unlistedProjectId] });
  });

  it("does not count a null or empty project field as naming a project", async () => {
    const made = await createApiToken(owner.id, { name: "scoped nulls", scopes: ["projects:write", "domains:write"], projectIds: [ownerProjectId] });
    const principal = (await principalFor(made.secret))!;
    const call = (id: string, input: Record<string, unknown>) => callEndpoint(principal, endpointById(id)!, input);
    const serverId = (await ctx.db.select().from(schema.servers)).find((row) => row.userId === owner.id)!.id;
    const before = (await ctx.db.select().from(schema.domains)).length;

    await expect(call("add_domain", { serverId, domain: "nulls.example.com", port: 3400, projectId: null })).rejects.toMatchObject({ status: 403 });
    await expect(call("create_database", { serverId, engine: "postgres", projectId: null })).rejects.toMatchObject({ status: 403 });
    await expect(call("create_status_collection", { name: "Empty", projectIds: [] })).rejects.toMatchObject({ status: 403 });
    expect(await ctx.db.select().from(schema.domains)).toHaveLength(before);
  });

  it("refuses changes to a domain that is attached to no project", async () => {
    const serverId = (await ctx.db.select().from(schema.servers)).find((row) => row.userId === owner.id)!.id;
    const now = new Date();
    const domainId = newId();
    await ctx.db.insert(schema.domains).values({ id: domainId, userId: owner.id, serverId, projectId: null, domain: "loose.example.com", port: 3300, status: "pending", createdAt: now, updatedAt: now });
    const made = await createApiToken(owner.id, { name: "scoped domains", scopes: ["domains:write"], projectIds: [ownerProjectId] });
    const principal = (await principalFor(made.secret))!;

    await expect(callEndpoint(principal, endpointById("remove_domain")!, { domainId })).rejects.toMatchObject({ status: 403 });
    // Nor by moving it into the token's own project first.
    await expect(callEndpoint(principal, endpointById("update_domain")!, { domainId, projectId: ownerProjectId })).rejects.toMatchObject({ status: 403 });
    expect(await ctx.db.select().from(schema.domains).where(eq(schema.domains.id, domainId))).toHaveLength(1);
    await ctx.db.delete(schema.domains).where(eq(schema.domains.id, domainId));
  });

  it("keeps other projects out of account-wide reads", async () => {
    await createStatusCollection(owner.id, { name: "Mixed", projectIds: [ownerProjectId, unlistedProjectId] });
    const own = await createStatusCollection(owner.id, { name: "Own", projectIds: [ownerProjectId] });
    const hook = (projectId: string) => createWebhook(owner.id, { url: `https://example.com/${projectId}`, events: ["deployment.succeeded"], projectId });
    const ownHook = (await hook(ownerProjectId)).webhook;
    const unlistedHook = (await hook(unlistedProjectId)).webhook;
    const made = await createApiToken(owner.id, {
      name: "scoped reader",
      scopes: ["projects:read", "activity:read", "resources:read", "webhooks:read"],
      projectIds: [ownerProjectId],
    });
    const principal = (await principalFor(made.secret))!;
    const call = async (id: string, input: Record<string, unknown> = {}) =>
      JSON.stringify(await callEndpoint(principal, endpointById(id)!, input));

    for (const id of ["get_activity", "get_audit_log", "get_usage", "list_notification_channels", "list_notification_rules"]) {
      const body = await call(id);
      expect(body, id).not.toMatch(new RegExp(`${unlistedProjectId}|${unlistedDeploymentId}|Unlisted|unlisted`));
      expect(body, id).toMatch(new RegExp(`${ownerProjectId}|Allowed`));
    }
    expect(JSON.parse(await call("get_usage")).usage.deployments.total).toBe(1);
    expect(JSON.parse(await call("list_status_collections")).collections.map((c: { id: string }) => c.id)).toEqual([own.id]);
    expect(await call("list_github_deploy_targets", { repo: "example/app" })).not.toContain(unlistedProjectId);

    await expect(call("get_notification_channel", { channelId: unlistedHook.id })).rejects.toMatchObject({ status: 404 });
    await expect(call("list_notification_deliveries", { channelId: unlistedHook.id })).rejects.toMatchObject({ status: 404 });
    await expect(call("get_notification_channel", { channelId: ownHook.id })).resolves.toContain(ownHook.id);
    const detail = (id: string) => run(getWebhookRoute as unknown as Handler, `/webhooks/${id}`, made.secret, { webhookId: id });
    expect((await detail(unlistedHook.id)).status).toBe(404);
    expect((await detail(ownHook.id)).status).toBe(200);

    // A token with no selection still sees everything.
    const all = (await principalFor((await createApiToken(owner.id, { name: "reader", scopes: ["activity:read"] })).secret))!;
    expect(JSON.stringify(await callEndpoint(all, endpointById("get_activity")!, {}))).toContain("Unlisted");
  });

  it("applies project scope to organization projects reached by deployment id", async () => {
    const now = new Date();
    const orgId = newId();
    await ctx.db.insert(schema.organizations).values({ id: orgId, name: "Org", slug: "org", ownerId: other.id, createdAt: now, updatedAt: now });
    await ctx.db.insert(schema.orgMembers).values([
      { orgId, userId: other.id, role: "owner", createdAt: now },
      { orgId, userId: owner.id, role: "admin", createdAt: now },
    ]);
    await ctx.db.update(schema.projects).set({ orgId }).where(eq(schema.projects.id, foreignProjectId));

    const made = await createApiToken(owner.id, { name: "scoped deployer", scopes: ["deployments:write"], projectIds: [ownerProjectId] });
    const principal = (await principalFor(made.secret))!;
    const state = async () =>
      (await ctx.db.select().from(schema.deployments).where(eq(schema.deployments.id, foreignDeploymentId)))[0].state;
    const before = await state();
    // The organization role alone would allow the cancel, so only the token's selection can refuse it.
    await expect(callEndpoint(principal, endpointById("cancel_deployment")!, { deploymentId: foreignDeploymentId })).rejects.toMatchObject({ status: 404 });
    expect(await state()).toBe(before);
  });
});
