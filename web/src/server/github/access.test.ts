import { generateKeyPairSync } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getCurrentUser } from "@/server/auth/current";
import { upsertUser } from "@/server/auth/session";
import { resetConfigForTests } from "@/server/config";
import { schema } from "@/server/db";
import { clearTokenCacheForTests, installationsForCode, saveInstallations } from "@/server/github/app";
import { handleGithubEvent } from "@/server/github/webhook";
import { createProject, deployBranch } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import { GET as listRepos } from "@/app/api/github/repos/route";
import { NextRequest } from "next/server";

vi.mock("@/server/auth/current", () => ({ getCurrentUser: vi.fn() }));

const INSTALLATION = 700;
const ENV = ["GITHUB_APP_ID", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY"];

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let guest: { id: string };
let admin: { id: string };
let serverId: string;
/** What each GitHub user can read; the installation itself covers both repositories. */
let grants: Record<string, string[]>;

const GITHUB_IDS: Record<string, number> = { guest: 1, boss: 2 };

function github(login: string) {
  return (async (input: string | URL) => {
    const url = String(input);
    if (url.includes("login/oauth/access_token")) return Response.json({ access_token: "user-token" });
    if (url.endsWith("/user")) return Response.json({ id: GITHUB_IDS[login], login });
    if (url.includes("/user/installations")) {
      // GitHub lists the installation for anyone who can read one repository in it.
      return Response.json({ installations: [{ id: INSTALLATION, app_id: 12345, account: { id: 900, login: "acme", type: "Organization" } }] });
    }
    if (url.includes("/access_tokens")) return Response.json({ token: "ghs", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    const permission = /\/repos\/(acme\/[^/]+)\/collaborators\/([^/]+)\/permission$/.exec(url);
    if (permission) {
      const [, repo, who] = permission;
      return Response.json({ permission: grants[who]?.includes(repo) ? "read" : "none", user: { id: GITHUB_IDS[who] } });
    }
    if (url.includes("/installation/repositories")) {
      return Response.json({
        repositories: ["acme/open", "acme/secret"].map((full_name, i) => ({
          id: i + 1, full_name, private: true, default_branch: "main", pushed_at: null, clone_url: `https://github.com/${full_name}.git`,
        })),
      });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;
}

async function link(userId: string, login: string) {
  await saveInstallations(userId, await installationsForCode("code", github(login)));
}

let port = 3100;
const create = (userId: string, name: string, repo: string, installationId: number | null = INSTALLATION) =>
  createProject(userId, {
    serverId, name, runtime: "node", startCommand: "node .", installationId, port: port++,
    repoUrl: `https://github.com/${repo}.git`, repoFullName: repo,
  });

beforeAll(async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  process.env.GITHUB_APP_ID = "12345";
  process.env.GITHUB_APP_CLIENT_ID = "Iv1.abc";
  process.env.GITHUB_APP_CLIENT_SECRET = "secret";
  process.env.GITHUB_APP_PRIVATE_KEY = privateKey.export({ type: "pkcs1", format: "pem" }).toString().replace(/\n/g, "\\n");
  resetConfigForTests();
  ctx = await useFreshDb();
  guest = await upsertUser({ id: "guest", name: "Guest", email: null, slackId: null });
  admin = await upsertUser({ id: "boss", name: "Boss", email: null, slackId: null });
  serverId = (await createServer(guest.id, "guest-n")).id;
});
afterAll(async () => {
  await ctx.cleanup();
  for (const key of ENV) delete process.env[key];
  resetConfigForTests();
});
beforeEach(async () => {
  clearTokenCacheForTests();
  grants = { guest: ["acme/open"], boss: ["acme/open", "acme/secret"] };
  vi.stubGlobal("fetch", github("guest"));
  await link(guest.id, "guest");
});
afterEach(() => vi.unstubAllGlobals());

describe("an organization installation", () => {
  it("lists only the repositories the user's own GitHub account can read", async () => {
    vi.mocked(getCurrentUser).mockResolvedValue(guest as never);
    const res = await listRepos(new NextRequest(`http://localhost/api/github/repos?installation=${INSTALLATION}`), { params: Promise.resolve({}) });
    const body = (await res.json()) as { repos: { fullName: string }[] };
    expect(body.repos.map((r) => r.fullName)).toEqual(["acme/open"]);
  });

  it("refuses a project on a repository the user cannot read", async () => {
    await expect(create(guest.id, "Stolen", "acme/secret")).rejects.toMatchObject({ status: 403 });
    await expect(create(guest.id, "Own", "acme/open")).resolves.toMatchObject({ repoFullName: "acme/open" });
  });

  it("stops deploying once the access is taken away", async () => {
    const project = await create(guest.id, "Later", "acme/open");
    grants.guest = [];
    clearTokenCacheForTests();
    await expect(deployBranch(guest.id, project.id)).rejects.toMatchObject({ status: 403 });
  });

  it("lets a second user link the same installation with their own access", async () => {
    await link(admin.id, "boss");
    const rows = await ctx.db.select().from(schema.githubInstallations);
    expect(rows.map((r) => r.userId).sort()).toEqual([admin.id, guest.id].sort());
  });

  it("ignores pushes of an unreadable repository for a project added by URL", async () => {
    const project = await create(guest.id, "By Url", "acme/secret", null);
    await ctx.db.update(schema.projects).set({ autoDeploy: true });
    const result = await handleGithubEvent("push", {
      ref: "refs/heads/main",
      after: "a".repeat(40),
      repository: { full_name: "acme/secret" },
      installation: { id: INSTALLATION },
    });
    expect(result.deployments).toEqual([]);
    expect(await ctx.db.select().from(schema.deployments)).not.toContainEqual(expect.objectContaining({ projectId: project.id }));
  });

  it("asks for a new link when Egg never learned which GitHub account made it", async () => {
    await ctx.db.update(schema.githubInstallations).set({ githubUserId: null, githubLogin: null, ownAccount: false });
    await expect(create(guest.id, "Old Link", "acme/open")).rejects.toMatchObject({ status: 403, message: expect.stringContaining("Connect GitHub again") });
  });
});
