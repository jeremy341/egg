import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POST } from "@/app/api/hooks/[provider]/[projectId]/route";
import { upsertUser } from "@/server/auth/session";
import { newId } from "@/server/crypto";
import { schema } from "@/server/db";
import { STOPPED_PUSH_NOTE } from "@/server/deploy/app-state";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import { updateProject } from "@/server/projects";
import { createProjectWebhook, removeProjectWebhook } from "./project-webhook";
import { createConnection, providerClientForUser } from "./connections";
import type { ProviderTransport } from "./api";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
let stranger: string;
let serverId: string;
let projectNumber = 0;

beforeAll(async () => {
  ctx = await useFreshDb();
  userId = (await upsertUser({ id: "bitbucket-owner", name: "owner", email: null, slackId: null })).id;
  stranger = (await upsertUser({ id: "bitbucket-other", name: "other", email: null, slackId: null })).id;
  serverId = (await createServer(userId, "bitbucket-test")).id;
});

afterAll(async () => {
  await ctx.cleanup();
});

async function makeProject(extra: Partial<typeof schema.projects.$inferInsert> = {}) {
  const n = ++projectNumber;
  const id = newId();
  await ctx.db.insert(schema.projects).values({
    id, userId, serverId, slug: `bb-${n}`, name: `Bitbucket ${n}`, repoFullName: "team/app", repoUrl: "https://bitbucket.org/team/app.git",
    sourceProvider: "bitbucket", productionBranch: "main", runtime: "node", port: 4200 + n, createdAt: new Date(), updatedAt: new Date(), ...extra,
  });
  return id;
}

const row = async (id: string) => (await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, id)).get())!;
const deployments = (id: string) => ctx.db.select().from(schema.deployments).where(eq(schema.deployments.projectId, id));

const change = (name: string, hash: string, type = "branch") => ({
  new: { type, name, target: { hash, message: "Ship it\n\nDetails", author: { user: { display_name: "Ada" } } } },
});
const payload = (changes: unknown[], fullName = "team/app") =>
  JSON.stringify({ repository: { full_name: fullName }, actor: { display_name: "Pusher" }, push: { changes } });

async function deliver(id: string, secret: string, body: string, headers: Record<string, string> = {}) {
  const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const response = await POST(
    new NextRequest(`http://localhost/api/hooks/bitbucket/${id}`, { method: "POST", body, headers: { "x-event-key": "repo:push", "x-hub-signature": signature, ...headers } }),
    { params: Promise.resolve({ provider: "bitbucket", projectId: id }) }
  );
  return { status: response.status, body: await response.json() as { handled?: boolean; deployments?: string[]; note?: string } };
}

describe("Bitbucket push webhook", () => {
  it("is set up once by the owner, turns push deploys on, and shows the secret only then", async () => {
    const id = await makeProject();
    await expect(createProjectWebhook(stranger, id)).rejects.toMatchObject({ status: 404 });
    const { url, secret } = await createProjectWebhook(userId, id);
    expect(url.endsWith(`/api/hooks/bitbucket/${id}`)).toBe(true);
    expect((await row(id)).providerWebhookSecretEnc).not.toContain(secret);
    expect((await row(id)).autoDeploy).toBe(true);
    // Replacing the secret keeps a choice to leave push deploys off.
    await ctx.db.update(schema.projects).set({ autoDeploy: false }).where(eq(schema.projects.id, id));
    expect((await createProjectWebhook(userId, id)).secret).not.toBe(secret);
    expect((await row(id)).autoDeploy).toBe(false);
    await removeProjectWebhook(userId, id);
    expect(await row(id)).toMatchObject({ providerWebhookSecretEnc: null, autoDeploy: false });
    await expect(createProjectWebhook(userId, await makeProject({ sourceProvider: "generic" }))).rejects.toMatchObject({ status: 400 });
  });

  it("queues the pushed commit of each updated branch, production and previews", async () => {
    const id = await makeProject();
    const { secret } = await createProjectWebhook(userId, id);
    const body = payload([change("feature/x", "b".repeat(40)), change("main", "A".repeat(40)), change("v1", "c".repeat(40), "tag"), { new: null }]);
    const first = await deliver(id, secret, body);
    expect(first.status).toBe(202);
    expect(first.body.deployments).toHaveLength(2);
    const queued = await deployments(id);
    expect(queued.map((d) => [d.branch, d.env, d.commitSha, d.source, d.commitMessage, d.author]).sort()).toEqual([
      ["feature/x", "preview", "b".repeat(40), "webhook", "Ship it", "Ada"],
      ["main", "production", "a".repeat(40), "webhook", "Ship it", "Ada"],
    ]);
    expect((await deliver(id, secret, body)).body.note).toBe("duplicate delivery");
    expect(await deployments(id)).toHaveLength(2);
  });

  it("deploys an identical push again when the host gives it a new request id", async () => {
    const id = await makeProject();
    const { secret } = await createProjectWebhook(userId, id);
    const body = payload([change("main", "d".repeat(40))]);
    const send = (request: string) => deliver(id, secret, body, { "x-request-uuid": request });
    expect((await send("first")).body.deployments).toHaveLength(1);
    await ctx.db.update(schema.deployments).set({ state: "ready" }).where(eq(schema.deployments.projectId, id));
    expect((await send("first")).body.note).toBe("duplicate delivery");
    expect((await send("second")).body.deployments).toHaveLength(1);
  });

  it("refuses unsigned, wrongly signed and unknown requests", async () => {
    const id = await makeProject();
    const body = payload([change("main", "d".repeat(40))]);
    expect((await deliver(id, "guess", body)).status).toBe(404);
    const { secret } = await createProjectWebhook(userId, id);
    expect((await deliver(id, "guess", body)).status).toBe(401);
    expect((await deliver(id, secret, body, { "x-hub-signature": "" })).status).toBe(401);
    expect((await deliver("no-such-project", secret, body)).status).toBe(404);
    expect((await deliver(id, secret, "{not json")).status).toBe(400);
    expect((await deliver(id, secret, body, { "x-event-key": "pullrequest:created" })).body.handled).toBe(false);
    expect((await deliver(id, secret, payload([change("main", "d".repeat(40))], "team/elsewhere"))).body.note).toMatch(/different repository/);
    expect((await deliver(id, secret, payload([change("--upload-pack=x", "d".repeat(40)), change("main", "abc123")]))).body.note).toMatch(/no branch/);
    expect(await deployments(id)).toHaveLength(0);
  });

  it("respects the auto-deploy switch and a stopped app", async () => {
    const off = await makeProject();
    const first = await createProjectWebhook(userId, off);
    await ctx.db.update(schema.projects).set({ autoDeploy: false }).where(eq(schema.projects.id, off));
    expect((await deliver(off, first.secret, payload([change("main", "e".repeat(40))]))).body.deployments).toEqual([]);

    const stopped = await makeProject({ stoppedAt: new Date() });
    const second = await createProjectWebhook(userId, stopped);
    const result = await deliver(stopped, second.secret, payload([change("main", "f".repeat(40))]));
    expect(result.body).toMatchObject({ deployments: [], note: STOPPED_PUSH_NOTE });
  });

  it("keeps the other branches when a Compose project has no preview for one", async () => {
    const id = await makeProject({ deploymentMode: "compose" });
    const { secret } = await createProjectWebhook(userId, id);
    const result = await deliver(id, secret, payload([change("feature/y", "1".repeat(40)), change("main", "2".repeat(40))]));
    expect(result.body.deployments).toHaveLength(1);
    expect(result.body.note).toMatch(/Compose/);
  });

  it("connects with an access token and keeps its workspace sealed beside it", async () => {
    const paths: string[] = [];
    const resolve = async () => ["93.184.216.34"];
    const transport: ProviderTransport = async (req) => {
      paths.push(req.path.split("?")[0]);
      const found = req.path === "/2.0/repositories/team/app";
      const data = { uuid: "{1}", full_name: "team/app", is_private: true, mainbranch: { name: "main" } };
      return { status: found ? 200 : 403, body: (async function* () { yield Buffer.from(JSON.stringify(data)); })() };
    };
    const input = { provider: "bitbucket", label: "Repo token", host: "https://bitbucket.org", accessToken: "bb-access-token" };
    await expect(createConnection(userId, input, { resolve, transport })).rejects.toThrow(/workspace or repository/);
    await expect(createConnection(userId, { ...input, scope: "a/b/c" }, { resolve, transport })).rejects.toMatchObject({ status: 400 });
    await expect(createConnection(userId, { ...input, host: "https://evil.example.com", scope: "team/app" }, { resolve, transport })).rejects.toThrow();
    const connection = await createConnection(userId, { ...input, scope: "team/app" }, { resolve, transport });
    const stored = (await ctx.db.select().from(schema.providerConnections).where(eq(schema.providerConnections.id, connection.id)).get())!;
    expect(JSON.stringify([connection, stored])).not.toContain("bb-access-token");
    const api = await providerClientForUser(userId, connection.id, "bitbucket", { resolve, transport });
    paths.length = 0;
    expect((await api.listRepositories(1)).repositories).toHaveLength(1);
    expect(paths).toEqual(["/2.0/repositories/team/app"]);
    expect(api.gitCredential()).toEqual({ origin: "https://bitbucket.org", username: "x-token-auth", password: "bb-access-token" });
  });
});

describe("GitLab, Forgejo and Codeberg push webhooks", () => {
  const push = (provider: string, commits: unknown[] = [], extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      object_kind: "push", ref: "refs/heads/main", after: "a".repeat(40), commits,
      ...(provider === "gitlab" ? { project: { path_with_namespace: "team/app" } } : { repository: { full_name: "team/app" } }),
      ...extra,
    });

  async function send(provider: string, id: string, secret: string, body: string) {
    const signed: Record<string, string> = provider === "gitlab"
      ? { "x-gitlab-event": "Push Hook", "x-gitlab-token": secret }
      : { "x-forgejo-event": "push", "x-forgejo-signature": createHmac("sha256", secret).update(body).digest("hex") };
    const response = await POST(
      new NextRequest(`http://localhost/api/hooks/${provider}/${id}`, { method: "POST", body, headers: signed }),
      { params: Promise.resolve({ provider, projectId: id }) }
    );
    return { status: response.status, body: await response.json() as { deployments?: string[]; note?: string } };
  }

  it.each(["gitlab", "forgejo", "codeberg"] as const)("deploys a %s push once its webhook is set up", async (provider) => {
    const id = await makeProject({ sourceProvider: provider });
    await expect(updateProject(userId, id, { autoDeploy: true })).rejects.toMatchObject({ status: 400 });
    const { url, secret } = await createProjectWebhook(userId, id);
    expect(url.endsWith(`/api/hooks/${provider}/${id}`)).toBe(true);
    await updateProject(userId, id, { autoDeploy: true });

    expect((await send(provider, id, "guess", push(provider))).status).toBe(401);
    // Another provider's address does not take this project's secret.
    expect((await send(provider === "gitlab" ? "forgejo" : "gitlab", id, secret, push(provider))).status).toBe(404);
    const elsewhere = push(provider, [], { project: { path_with_namespace: "team/other" }, repository: { full_name: "team/other" } });
    expect((await send(provider, id, secret, elsewhere)).body.note).toMatch(/different repository/);

    const delivered = await send(provider, id, secret, push(provider));
    expect(delivered).toMatchObject({ status: 202, body: { deployments: [expect.any(String)] } });
    expect(await deployments(id)).toMatchObject([{ env: "production", commitSha: "a".repeat(40), source: "webhook" }]);
  });

  it("does not skip a push by watch paths when the host listed only some of its commits", async () => {
    const docsOnly = [{ added: [], removed: [], modified: ["docs/readme.md"] }];
    for (const [provider, count] of [["gitlab", "total_commits_count"], ["forgejo", "total_commits"]] as const) {
      const id = await makeProject({ sourceProvider: provider, watchPathsInclude: JSON.stringify(["src/**"]) });
      const { secret } = await createProjectWebhook(userId, id);
      expect((await send(provider, id, secret, push(provider, docsOnly))).body.note).toMatch(/watched path/);
      expect((await send(provider, id, secret, push(provider, docsOnly, { [count]: 9 }))).body.deployments).toHaveLength(1);
    }
  });
});
