import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { schema } from "@/server/db";
import { GithubError } from "@/server/github/app";
import { leaveOrganization } from "@/server/organizations";
import { acceptTransfer, requestTransfer } from "@/server/ownership-transfer";
import { getProjectConnection, replaceProjectConnection } from "@/server/project-connection";
import { createConnection, providerClientForUser } from "@/server/providers/connections";
import type { ProviderTransport } from "@/server/providers/api";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
const t0 = new Date("2026-11-01T12:00:00Z");
const HOST = "https://git.example.com";
const resolve = async () => ["93.184.216.34"];
const json = (value: unknown) => ({ status: 200, body: (async function* () { yield Buffer.from(JSON.stringify(value)); })() });

/** Which tokens can read the private repository, and every token the fake provider was shown. */
let allowed: string[] = [];
let seen: (string | undefined)[] = [];
let isPrivate = true;
let cloneUrl = `${HOST}/a/b.git`;
/** Runs while the provider is being asked, to act like something else happening at the same time. */
let during: (() => Promise<void>) | null = null;
const transport: ProviderTransport = async (request) => {
  const auth = request.headers.authorization;
  seen.push(auth);
  await during?.();
  if (isPrivate && !allowed.some((token) => auth === `Bearer ${token}`)) return { status: 404, body: (async function* () {})() };
  if (request.path.includes("/branches/")) return json({ commit: { id: "a".repeat(40) } });
  return json({ id: 1, full_name: "a/b", clone_url: cloneUrl, private: isPrivate, default_branch: "main", pushed_at: null });
};
const deps = { provider: { resolve, transport } };

async function connect(userId: string, accessToken: string, host = HOST) {
  return (await createConnection(userId, { provider: "forgejo", label: `${userId} account`, host, accessToken }, { resolve, transport: async () => json([]) })).id;
}

let seq = 0;
async function project(values: Partial<typeof schema.projects.$inferInsert> = {}) {
  const id = `c${++seq}`;
  await ctx.db.insert(schema.projects).values({
    id, userId: "owner", serverId: "s", slug: id, name: id, repoUrl: `${HOST}/a/b.git`, repoFullName: "a/b",
    sourceProvider: "forgejo", runtime: "node", port: 3000, orgId: "org", createdAt: t0, updatedAt: t0, ...values,
  });
  return id;
}
const row = async (id: string) => (await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, id)).get())!;
const audits = async (id: string) =>
  ctx.db.select().from(schema.auditLog).where(and(eq(schema.auditLog.target, id), eq(schema.auditLog.action, "project.connection")));

let ownerConnection: string;
let departedConnection: string;

beforeAll(async () => {
  ctx = await useFreshDb();
  const ids = ["owner", "departed", "orgAdmin", "member", "stranger"];
  await ctx.db.insert(schema.users).values(ids.map((id) => ({ id, hackClubId: id, name: id, email: `${id}@example.com`, createdAt: t0 })));
  await ctx.db.insert(schema.servers).values({ id: "s", userId: "owner", nestUsername: "owner", host: "host", publicKey: "key", privateKeyEnc: "sealed", keyFingerprint: "fp", createdAt: t0 });
  await ctx.db.insert(schema.organizations).values({ id: "org", name: "Org", slug: "org", ownerId: "orgAdmin", createdAt: t0, updatedAt: t0 });
  await ctx.db.insert(schema.orgMembers).values([
    { orgId: "org", userId: "orgAdmin", role: "owner", createdAt: t0 },
    { orgId: "org", userId: "owner", role: "member", createdAt: t0 },
    { orgId: "org", userId: "departed", role: "member", createdAt: t0 },
    { orgId: "org", userId: "member", role: "member", createdAt: t0 },
  ]);
  await ctx.db.insert(schema.githubInstallations).values([
    { id: 11, userId: "owner", accountLogin: "a", accountType: "User", ownAccount: true, createdAt: t0 },
    { id: 22, userId: "departed", accountLogin: "a", accountType: "Organization", ownAccount: true, createdAt: t0 },
  ]);
  ownerConnection = await connect("owner", "owner-token");
  departedConnection = await connect("departed", "departed-token");
});
afterAll(async () => ctx.cleanup());
beforeEach(() => {
  allowed = ["owner-token", "departed-token"];
  seen = [];
  isPrivate = true;
  cloneUrl = `${HOST}/a/b.git`;
  during = null;
});

describe("replacing a departed member's connection", () => {
  it("covers the whole handover: the new owner swaps in their own, and only that token is used", async () => {
    const id = await project({ userId: "departed", providerConnectionId: departedConnection, autoDeploy: true, providerWebhookSecretEnc: "sealed" });
    await ctx.db.insert(schema.projectMembers).values({ projectId: id, userId: "owner", role: "member", createdAt: t0 });
    await acceptTransfer("owner", (await requestTransfer("departed", id, "owner")).id);
    await leaveOrganization("departed", "org");

    // The old token cannot be opened as the new owner, so deployments stop instead of borrowing it.
    await expect(providerClientForUser("owner", departedConnection, "forgejo", deps.provider)).rejects.toMatchObject({ status: 404 });
    const before = await getProjectConnection("owner", id);
    expect(before).toMatchObject({ holder: "other", currentId: null });
    expect(JSON.stringify(before)).not.toContain("departed");
    expect(JSON.stringify(before)).not.toContain(departedConnection);

    const after = await replaceProjectConnection("owner", id, ownerConnection, deps);
    expect(after).toMatchObject({ holder: "you", currentId: ownerConnection });
    expect(new Set(seen)).toEqual(new Set(["Bearer owner-token"]));
    expect(await row(id)).toMatchObject({ providerConnectionId: ownerConnection, repoUrl: `${HOST}/a/b.git`, autoDeploy: false, providerWebhookSecretEnc: null });
    // The person who left has no way back in.
    await expect(getProjectConnection("departed", id)).rejects.toMatchObject({ status: 404 });
    await expect(replaceProjectConnection("departed", id, departedConnection, deps)).rejects.toMatchObject({ status: 404 });
  });

  it("audits the change under the organization, without the connection, its label or a token", async () => {
    const id = await project();
    await replaceProjectConnection("owner", id, ownerConnection, deps);
    const [entry, ...more] = await audits(id);
    expect(more).toEqual([]);
    expect(entry).toMatchObject({ userId: "owner", orgId: "org", level: "organization" });
    expect(JSON.parse(entry.meta!)).toEqual({ provider: "forgejo", from: "none", to: "you" });
  });
});

describe("who may replace it", () => {
  it("refuses an organization admin with 403, and an old project role or a stranger with 404", async () => {
    const id = await project();
    await ctx.db.insert(schema.projectMembers).values({ projectId: id, userId: "member", role: "admin", createdAt: t0 });
    const mine = await connect("orgAdmin", "owner-token");
    for (const [user, status] of [["orgAdmin", 403], ["member", 404], ["stranger", 404]] as const) {
      await expect(replaceProjectConnection(user, id, mine, deps)).rejects.toMatchObject({ status });
      // Nor may they list the owner's connections.
      await expect(getProjectConnection(user, id)).rejects.toMatchObject({ status });
    }
    expect(seen).toEqual([]);
    expect(await row(id)).toMatchObject({ providerConnectionId: null });
    expect(await audits(id)).toEqual([]);
  });

  it("refuses somebody else's connection exactly like a missing one, without using its token", async () => {
    const id = await project();
    await expect(replaceProjectConnection("owner", id, departedConnection, deps)).rejects.toMatchObject({ status: 404, message: "Connection not found" });
    await expect(replaceProjectConnection("owner", id, "nope", deps)).rejects.toMatchObject({ status: 404, message: "Connection not found" });
    expect(seen).toEqual([]);
    expect(await row(id)).toMatchObject({ providerConnectionId: null });
  });

  it("refuses a suspended owner whose grace period is over", async () => {
    const id = await project();
    await ctx.db.update(schema.users).set({ status: "suspended", suspendedAt: t0, graceEndsAt: t0 }).where(eq(schema.users.id, "owner"));
    await expect(replaceProjectConnection("owner", id, ownerConnection, deps)).rejects.toMatchObject({ code: "account_suspended" });
    await ctx.db.update(schema.users).set({ status: "active", suspendedAt: null, graceEndsAt: null }).where(eq(schema.users.id, "owner"));
  });
});

describe("what it may be replaced with", () => {
  it("refuses a connection that cannot read the repository, and keeps the old one", async () => {
    const id = await project({ providerConnectionId: departedConnection });
    allowed = ["departed-token"];
    await expect(replaceProjectConnection("owner", id, ownerConnection, deps)).rejects.toMatchObject({ status: 400 });
    expect(await row(id)).toMatchObject({ providerConnectionId: departedConnection });
    expect(await audits(id)).toEqual([]);
  });

  it("refuses a same-named repository on another server, and does not offer that connection", async () => {
    const id = await project();
    const elsewhere = await connect("owner", "owner-token", "https://git.example.org");
    cloneUrl = "https://git.example.org/a/b.git";
    expect((await getProjectConnection("owner", id)).options.map((o) => o.id)).toEqual([ownerConnection]);
    await expect(replaceProjectConnection("owner", id, elsewhere, deps)).rejects.toMatchObject({ status: 400 });
    expect(await row(id)).toMatchObject({ providerConnectionId: null });
    // The token for the other server was never shown to anybody: the host is checked before any request.
    expect(seen).toEqual([]);
  });

  it("refuses a connection made for another kind of provider like a missing one", async () => {
    const id = await project();
    const gitlab = (await createConnection("owner", { provider: "gitlab", label: "lab", host: HOST, accessToken: "owner-token" }, { resolve, transport: async () => json([]) })).id;
    await expect(replaceProjectConnection("owner", id, gitlab, deps)).rejects.toMatchObject({ status: 404, message: "Connection not found" });
    expect(seen).toEqual([]);
    expect(await row(id)).toMatchObject({ providerConnectionId: null });
  });

  it("drops the connection only when the repository is public, and asks without a token", async () => {
    const id = await project({ providerConnectionId: departedConnection });
    await expect(replaceProjectConnection("owner", id, null, deps)).rejects.toMatchObject({ status: 400 });
    expect(await row(id)).toMatchObject({ providerConnectionId: departedConnection });
    isPrivate = false;
    expect(await replaceProjectConnection("owner", id, null, deps)).toMatchObject({ holder: "none" });
    expect(new Set(seen)).toEqual(new Set([undefined]));
  });

  it("refuses when the project changes hands while the provider is being asked", async () => {
    const id = await project();
    during = async () => {
      during = null;
      await ctx.db.update(schema.projects).set({ userId: "member" }).where(eq(schema.projects.id, id));
    };
    await expect(replaceProjectConnection("owner", id, ownerConnection, deps)).rejects.toMatchObject({ status: 409 });
    expect(await row(id)).toMatchObject({ providerConnectionId: null });
  });

  it("refuses the connection already in use, and projects with nothing to connect", async () => {
    const id = await project({ providerConnectionId: ownerConnection });
    await expect(replaceProjectConnection("owner", id, ownerConnection, deps)).rejects.toMatchObject({ status: 400 });
    const image = await project({ deploymentMode: "image", sourceProvider: "github", repoFullName: null });
    await expect(getProjectConnection("owner", image)).rejects.toMatchObject({ status: 400 });
    const generic = await project({ sourceProvider: "generic" });
    await expect(getProjectConnection("owner", generic)).rejects.toMatchObject({ status: 400 });
  });
});

describe("GitHub projects", () => {
  const github = (values: Partial<typeof schema.projects.$inferInsert> = {}) =>
    project({ sourceProvider: "github", repoUrl: "https://github.com/a/b", installationId: 22, ...values });

  it("moves to the owner's own installation after checking the repository and branch through it", async () => {
    const id = await github({ autoDeploy: true });
    const verifyGithub = vi.fn(async () => ({ fullName: "a/b", cloneUrl: "https://github.com/a/b.git" }));
    expect(await getProjectConnection("owner", id)).toMatchObject({ holder: "other", currentId: null, options: [{ id: "11", label: "a" }], publicAllowed: false });
    expect(await replaceProjectConnection("owner", id, "11", { verifyGithub })).toMatchObject({ holder: "you", currentId: "11" });
    expect(verifyGithub).toHaveBeenCalledExactlyOnceWith(11, "a/b", "main");
    // Pushes are trusted by installation, so they follow the new one and stay switched on.
    expect(await row(id)).toMatchObject({ installationId: 11, autoDeploy: true });
  });

  it("refuses an installation linked by someone else before asking GitHub", async () => {
    const id = await github({ installationId: null });
    const verifyGithub = vi.fn();
    for (const choice of ["22", "33", "11x", "-11", "1e1"]) {
      await expect(replaceProjectConnection("owner", id, choice, { verifyGithub })).rejects.toMatchObject({ status: 404 });
    }
    await expect(replaceProjectConnection("owner", await github(), null, { verifyGithub })).rejects.toMatchObject({ status: 400 });
    expect(verifyGithub).not.toHaveBeenCalled();
    expect(await row(id)).toMatchObject({ installationId: null });
  });

  it("refuses when the installation cannot see the repository, and says so differently when GitHub is down", async () => {
    const id = await github();
    const failing = (status?: number) => ({ verifyGithub: vi.fn(async () => { throw new GithubError("no", status); }) });
    await expect(replaceProjectConnection("owner", id, "11", failing(404))).rejects.toMatchObject({ status: 400 });
    await expect(replaceProjectConnection("owner", id, "11", failing(500))).rejects.toMatchObject({ status: 502 });
    expect(await row(id)).toMatchObject({ installationId: 22 });
  });
});
