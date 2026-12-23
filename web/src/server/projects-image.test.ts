import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { upsertUser } from "@/server/auth/session";
import { HttpError } from "@/server/http";
import { createProject, enqueueDeployment, updateProject, type ProjectRow } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
let serverId: string;

const base = {
  repoUrl: "https://github.com/example/image-app",
  runtime: "node" as const,
  startCommand: "node server.js",
};

beforeAll(async () => {
  ctx = await useFreshDb();
  userId = (await upsertUser({ id: "image-owner", name: "Owner", email: null, slackId: null })).id;
  serverId = (await createServer(userId, "image-server")).id;
});

afterAll(async () => {
  await ctx.cleanup();
});

// Each app on a server needs its own listen port, so helper apps take the next free port from 9000.
let nextPort = 9000;
function image(name: string, extra: Record<string, unknown> = {}) {
  return createProject(userId, { serverId, name, deploymentMode: "image", imageRef: "nginx:1.27", repoUrl: "", port: nextPort++, ...extra });
}

/** A validation refusal: a 400 from the app layer, or a schema error. */
async function refused(promise: Promise<unknown>) {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err instanceof HttpError ? err.status : err instanceof ZodError ? 400 : null).toBe(400);
}

describe("image apps: create and reference checks", () => {
  it("creates an image app with port 80, auto pull, and no auto deploy", async () => {
    const p: ProjectRow = await createProject(userId, { serverId, name: "Image Default", deploymentMode: "image", imageRef: "nginx:1.27", repoUrl: "" });
    expect(p.deploymentMode).toBe("image");
    expect(p.imageRef).toBe("nginx:1.27");
    expect(p.port).toBe(80);
    expect(p.containerPort).toBe(80);
    expect(p.pullPolicy).toBe("auto");
    expect(p.autoDeploy).toBe(false);
  });

  it("refuses a missing image reference", async () => {
    await refused(createProject(userId, { serverId, name: "No Ref", deploymentMode: "image", repoUrl: "" }));
  });

  it("refuses a malformed reference and a bad registry host", async () => {
    await refused(image("Bad Ref", { imageRef: "ghcr.io/Owner/app" }));
    await refused(image("Bad Host", { imageRef: "https://ghcr.io/owner/app" }));
  });

  it("refuses a source port below 1024, while an image app may use any port it names", async () => {
    await refused(createProject(userId, { ...base, serverId, name: "Low Port", port: 80 }));
    const p = await createProject(userId, { serverId, name: "Image Low", deploymentMode: "image", imageRef: "nginx:1.27", repoUrl: "", port: 8088 });
    expect(p.port).toBe(8088);
  });
});

describe("pull policy is stored per app", () => {
  it("stores the policy chosen at create time", async () => {
    expect((await image("Always Pull", { pullPolicy: "always" })).pullPolicy).toBe("always");
    expect((await image("Cached Pull", { pullPolicy: "cached" })).pullPolicy).toBe("cached");
  });

  it("stores a change on update and keeps it on a later unrelated update", async () => {
    const p = await image("Pull Change");
    const changed = await updateProject(userId, p.id, { pullPolicy: "always" });
    expect(changed.pullPolicy).toBe("always");
    const renamed = await updateProject(userId, p.id, { name: "Pull Change Renamed" });
    expect(renamed.pullPolicy).toBe("always");
  });

  it("refuses a pull policy on a source app", async () => {
    await refused(createProject(userId, { ...base, serverId, name: "Source Pull", port: 3801, pullPolicy: "always" }));
    const src = await createProject(userId, { ...base, serverId, name: "Source Pull Ok", port: 3802 });
    await refused(updateProject(userId, src.id, { pullPolicy: "always" }));
  });
});

describe("image apps: update and deploy", () => {
  it("changes the reference through update and checks it", async () => {
    const p = await image("Ref Change");
    const updated = await updateProject(userId, p.id, { imageRef: "ghcr.io/owner/app:2.0.0" });
    expect(updated.imageRef).toBe("ghcr.io/owner/app:2.0.0");
    await refused(updateProject(userId, p.id, { imageRef: "ghcr.io/owner/APP" }));
  });

  it("refuses auto deploy for an image app", async () => {
    const p = await image("No Auto");
    await refused(updateProject(userId, p.id, { autoDeploy: true }));
  });

  it("does not queue a deployment for an image app yet", async () => {
    const p = await image("Queue Refused");
    await refused(enqueueDeployment(p, { env: "production", source: "manual", branch: "main" }));
  });
});
