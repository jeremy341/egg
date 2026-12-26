import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/hooks/push/[token]/route";
import { upsertUser } from "@/server/auth/session";
import { newId, sha256Hex } from "@/server/crypto";
import { schema } from "@/server/db";
import { STOPPED_PUSH_NOTE } from "@/server/deploy/app-state";
import { handlePushWebhook, normalizePushPayload } from "@/server/providers/push-webhook";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

const SHA = "a".repeat(40);
let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
let serverId: string;
let projectNumber = 0;

beforeAll(async () => {
  ctx = await useFreshDb();
  const user = await upsertUser({ id: "push-webhook-test", name: "Push Test", email: null, slackId: null });
  userId = user.id;
  serverId = (await createServer(userId, "push-hook-test")).id;
});

afterAll(async () => {
  await ctx.cleanup();
});

async function makeProject(options: {
  autoDeploy?: boolean;
  productionBranch?: string;
  watchPathsInclude?: string[];
  watchPathsExclude?: string[];
} = {}) {
  const n = ++projectNumber;
  const token = `ndh_push_test_${n}`;
  const projectId = newId();
  const now = new Date();
  await ctx.db.insert(schema.projects).values({
    id: projectId,
    userId,
    serverId,
    slug: `push-hook-${n}`,
    name: `Push Hook ${n}`,
    repoUrl: "https://gitlab.com/example/project.git",
    sourceProvider: "gitlab",
    productionBranch: options.productionBranch ?? "main",
    runtime: "node",
    port: 4100 + n,
    autoDeploy: options.autoDeploy ?? true,
    hookHash: sha256Hex(token),
    watchPathsInclude: JSON.stringify(options.watchPathsInclude ?? []),
    watchPathsExclude: JSON.stringify(options.watchPathsExclude ?? []),
    createdAt: now,
    updatedAt: now,
  });
  const project = await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get();
  if (!project) throw new Error("Project fixture was not inserted");
  return { project, token };
}

function push(branch = "main", sha = SHA, extra: Record<string, unknown> = {}) {
  return {
    ref: `refs/heads/${branch}`,
    after: sha,
    commits: [{ added: [], removed: [], modified: ["src/app.ts"] }],
    head_commit: { message: "Deploy this commit\nDetails", author: { name: "Ada Lovelace", username: "ada" } },
    pusher: { name: "Push User", username: "pusher" },
    ...extra,
  };
}

function request(token: string, body: string, headers: Record<string, string> = {}) {
  return POST(
    new NextRequest(`http://localhost/api/hooks/push/${token}`, { method: "POST", body, headers }),
    { params: Promise.resolve({ token }) }
  );
}

describe("push webhook payload normalization", () => {
  it.each([
    ["GitLab", new Headers({ "x-gitlab-event": "Push Hook" }), {
      object_kind: "push",
      ref: "refs/heads/release/v2",
      after: SHA,
      user_name: "GitLab Pusher",
      commits: [{ added: ["src/new.ts"], removed: [], modified: [], message: "GitLab title\nbody", author: { name: "GitLab Author" } }],
    }, "gitlab", "GitLab title", "GitLab Author"],
    ["Gitea", new Headers({ "x-gitea-event": "push" }), {
      ...push("feature/gitea"),
    }, "gitea", "Deploy this commit", "ada"],
    ["Forgejo", new Headers({ "x-forgejo-event": "push" }), {
      ...push("feature/forgejo"),
    }, "forgejo", "Deploy this commit", "ada"],
    ["generic HTTPS", new Headers(), {
      ref: "refs/heads/feature/generic",
      after: SHA,
      commits: [{ added: ["src/generic.ts"], removed: [], modified: [] }],
      pusher: "generic-user",
      head_commit: { message: "Generic title", author: { name: "Generic Author" } },
    }, "generic", "Generic title", "Generic Author"],
  ])("extracts branch, SHA, message, author, and changed paths for %s", (_label, headers, payload, provider, message, author) => {
    const result = normalizePushPayload(headers as Headers, payload);
    expect(result).toMatchObject({
      handled: true,
      push: {
        provider,
        branch: String((payload as { ref: string }).ref).slice("refs/heads/".length),
        sha: SHA,
        commitMessage: message,
        author,
        commits: [{ added: expect.any(Array) }],
      },
    });
  });

  it("rejects unsafe branches and overlong payload strings", () => {
    expect(normalizePushPayload(new Headers(), push("<script>alert(1)</script>"))).toMatchObject({ handled: false });
    expect(normalizePushPayload(new Headers(), push("main", SHA, {
      pusher: { name: "x".repeat(5000) },
    }))).toMatchObject({ handled: false });
  });

  it("ignores non-push provider events", () => {
    expect(normalizePushPayload(new Headers({ "x-gitea-event": "issues" }), push())).toMatchObject({
      handled: false,
    });
  });
});

describe("push webhook deployment", () => {
  it("does not start a stopped app on a production push, but still builds previews", async () => {
    const { project, token } = await makeProject();
    await ctx.db.update(schema.projects).set({ stoppedAt: new Date() }).where(eq(schema.projects.id, project.id));
    const headers = new Headers({ "x-gitea-event": "push" });
    const send = (payload: ReturnType<typeof push>) => handlePushWebhook(token, headers, payload, JSON.stringify(payload));
    expect(await send(push("main"))).toMatchObject({ handled: true, deployments: [], note: STOPPED_PUSH_NOTE });
    expect((await send(push("feature/while-stopped", "c".repeat(40)))).deployments).toHaveLength(1);
  });

  it("accepts a feature-branch push on a Compose or image app with a note, not an error", async () => {
    for (const deploymentMode of ["compose", "image"] as const) {
      const { project, token } = await makeProject();
      await ctx.db.update(schema.projects).set({ deploymentMode }).where(eq(schema.projects.id, project.id));
      const response = await request(token, JSON.stringify(push("feature/x")), { "x-gitea-event": "push" });
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ deployments: [], note: expect.stringContaining("no previews") });
    }
  });

  it("queues production and preview deployments with the normalized commit data", async () => {
    const { project, token } = await makeProject();
    const headers = new Headers({ "x-gitea-event": "push" });
    const production = await handlePushWebhook(token, headers, push("main"), JSON.stringify(push("main")));
    const previewPayload = push("feature/preview", "b".repeat(40));
    const preview = await handlePushWebhook(token, headers, previewPayload, JSON.stringify(previewPayload));

    expect(production.deployments).toHaveLength(1);
    expect(preview.deployments).toHaveLength(1);
    const deployments = await ctx.db.select().from(schema.deployments).where(eq(schema.deployments.projectId, project.id));
    expect(deployments).toEqual(expect.arrayContaining([
      expect.objectContaining({ env: "production", source: "webhook", branch: "main", commitSha: SHA, commitMessage: "Deploy this commit", author: "ada" }),
      expect.objectContaining({ env: "preview", source: "webhook", branch: "feature/preview", commitSha: "b".repeat(40) }),
    ]));
  });

  it("skips changes outside the project's watch paths", async () => {
    const { token } = await makeProject({ watchPathsInclude: ["src/**"] });
    const payload = push("main", SHA, { commits: [{ added: [], removed: [], modified: ["README.md"] }] });
    const result = await handlePushWebhook(token, new Headers({ "x-gitea-event": "push" }), payload, JSON.stringify(payload));
    expect(result).toMatchObject({ handled: true, deployments: [] });
  });

  it("fails open when changed paths are absent", async () => {
    const { token } = await makeProject({ watchPathsInclude: ["src/**"] });
    const payload = { ref: "refs/heads/main", after: "c".repeat(40) };
    const result = await handlePushWebhook(token, new Headers(), payload, JSON.stringify(payload));
    expect(result.deployments).toHaveLength(1);
  });

  it("suppresses a repeated active branch and SHA even when the delivery body differs", async () => {
    const { token } = await makeProject();
    const headers = new Headers({ "x-gitea-event": "push" });
    const first = push("main", SHA, { pusher: { name: "first" } });
    const second = push("main", SHA, { pusher: { name: "second" } });
    expect((await handlePushWebhook(token, headers, first, JSON.stringify(first))).deployments).toHaveLength(1);
    expect(await handlePushWebhook(token, headers, second, JSON.stringify(second))).toMatchObject({ handled: true, deployments: [] });
  });

  it("suppresses an exact delivery replay", async () => {
    const { token } = await makeProject();
    const payload = push("main", "d".repeat(40));
    const raw = JSON.stringify(payload);
    const headers = new Headers({ "x-gitea-event": "push" });
    expect((await handlePushWebhook(token, headers, payload, raw)).deployments).toHaveLength(1);
    expect(await handlePushWebhook(token, headers, payload, raw)).toMatchObject({
      handled: false,
      deployments: [],
    });
  });

  it("deploys the same commit again when it is pushed again later", async () => {
    const { token } = await makeProject();
    const headers = new Headers({ "x-gitea-event": "push" });
    const payload = { ref: "refs/heads/main", after: "e".repeat(40) };
    const send = () => handlePushWebhook(token, headers, payload, JSON.stringify(payload));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect((await send()).deployments).toHaveLength(1);
      await ctx.db.update(schema.deployments).set({ state: "ready" });
      expect((await send()).note).toBe("duplicate delivery");
      vi.setSystemTime(Date.now() + 10 * 60_000);
      expect((await send()).deployments).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells a redelivery from a new push by the delivery id", async () => {
    const { token } = await makeProject();
    const payload = { ref: "refs/heads/main", after: "f".repeat(40) };
    const send = (delivery: string) =>
      handlePushWebhook(token, new Headers({ "x-gitea-event": "push", "x-gitea-delivery": delivery }), payload, JSON.stringify(payload));
    expect((await send("one")).deployments).toHaveLength(1);
    await ctx.db.update(schema.deployments).set({ state: "ready" });
    expect((await send("one")).note).toBe("duplicate delivery");
    expect((await send("two")).deployments).toHaveLength(1);
  });

  it("skips deleted branches and zero-SHA pushes", async () => {
    const { token } = await makeProject();
    const headers = new Headers({ "x-gitea-event": "push" });
    expect(await handlePushWebhook(token, headers, push("main", "0".repeat(40)), "zero")).toMatchObject({ handled: false, deployments: [] });
    expect(await handlePushWebhook(token, headers, push("main", SHA, { deleted: true }), "deleted")).toMatchObject({ handled: false, deployments: [] });
  });

  it("does not deploy when auto-deploy is disabled", async () => {
    const { token } = await makeProject({ autoDeploy: false });
    const payload = push();
    expect(await handlePushWebhook(token, new Headers({ "x-gitea-event": "push" }), payload, JSON.stringify(payload))).toMatchObject({ handled: true, deployments: [] });
  });
});

describe("push webhook route", () => {
  it("returns the deploy hook's 404 error shape for a bad token", async () => {
    const res = await request("ndh_unknown", JSON.stringify(push()));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "not_found" } });
  });

  it("refuses an oversized body", async () => {
    const res = await request("ndh_unknown", "{}", { "content-length": String(1024 * 1024 + 1) });
    expect(res.status).toBe(413);
  });

});
