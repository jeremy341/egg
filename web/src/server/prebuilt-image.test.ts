import { describe, expect, it, beforeAll, afterAll, vi } from "vitest";
import { eq } from "drizzle-orm";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { createProject, createProjectInput, enqueueDeployment, updateProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import { composeMainImage, validateResolvedCompose } from "@/server/deploy/docker-target";
import { generatePrebuiltCompose, registryImageOf } from "@/server/deploy/prebuilt-compose";
import { DeployError, runDeployJob } from "@/server/deploy/pipeline";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
let serverId: string;

beforeAll(async () => {
  ctx = await useFreshDb();
  userId = (await upsertUser({ id: "prebuilt-owner", name: "Prebuilt Owner", email: null, slackId: null })).id;
  serverId = (await createServer(userId, "prebuilt-server")).id;
});

afterAll(async () => {
  await ctx.cleanup();
});

describe("prebuilt image projects", () => {
  it("accepts bounded lowercase Docker references only in Compose mode", () => {
    const base = {
      serverId: "s1",
      name: "Image",
      runtime: "node",
      deploymentMode: "compose",
      prebuiltImage: "registry.example.com/acme/api:v1",
      port: 3200,
    };
    expect(createProjectInput.safeParse(base).success).toBe(true);
    expect(createProjectInput.safeParse({
      ...base,
      prebuiltImage: `registry.example.com:5000/acme/api@sha256:${"a".repeat(64)}`,
    }).success).toBe(true);
    expect(createProjectInput.safeParse({ ...base, prebuiltImage: `registry.example.com/${"a".repeat(490)}` }).success).toBe(false);
    for (const prebuiltImage of ["Registry.example.com/api:v1", "api with space", "api\nimage", "api:"]) {
      expect(createProjectInput.safeParse({ ...base, prebuiltImage }).success).toBe(false);
    }
    expect(createProjectInput.safeParse({ ...base, deploymentMode: "dockerfile" }).success).toBe(false);
  });

  it("creates a Compose project without a repository and skips provider validation", async () => {
    const project = await createProject(userId, {
      serverId,
      name: "Image Only",
      runtime: "node",
      deploymentMode: "compose",
      prebuiltImage: "ghcr.io/acme/api:v1.2.3",
      buildLocation: "github",
      sourceProvider: "github",
      providerConnectionId: "ignored-connection",
      installationId: 987654,
      repoFullName: "wrong/repository",
      port: 3201,
    });

    expect(project).toMatchObject({
      repoUrl: "docker://ghcr.io/acme/api:v1.2.3",
      repoFullName: null,
      sourceProvider: "generic",
      providerConnectionId: null,
      installationId: null,
      prebuiltImage: "ghcr.io/acme/api:v1.2.3",
      composeFilePath: "compose.yaml",
      composeService: "app",
      buildLocation: "container",
      autoDeploy: false,
    });
  });

  it("packages a prebuilt Compose file without invoking the repository source builder", async () => {
    const project = await createProject(userId, {
      serverId,
      name: "Pipeline Image",
      slug: "pipeline-image",
      runtime: "node",
      deploymentMode: "compose",
      prebuiltImage: "ghcr.io/acme/pipeline:v1",
      containerPort: 8080,
      port: 3205,
    });
    const deployment = await enqueueDeployment(project, {
      env: "production",
      source: "manual",
      branch: project.productionBranch,
      triggeredBy: userId,
    });
    const sourceBuild = vi.fn();
    const connect = vi.fn(async () => { throw new DeployError("Stopped after source packaging."); });

    await runDeployJob(deployment.id, {
      sourceBuild,
      connect,
      unitDir: "/etc/systemd/system",
      healthTimeoutSeconds: 1,
    });

    expect(sourceBuild).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledOnce();
    const saved = await ctx.db.select().from(schema.deployments).where(eq(schema.deployments.id, deployment.id)).get();
    expect(saved).toMatchObject({
      commitSha: null,
      commitMessage: "Using prebuilt image ghcr.io/acme/pipeline:v1",
      archiveBytes: expect.any(Number),
      state: "error",
    });
  });

  it("can set a prebuilt image on a repository-backed Compose project", async () => {
    const repoProject = await createProject(userId, {
      serverId,
      name: "Repo Compose",
      slug: "repo-compose",
      repoUrl: "https://github.com/acme/api",
      repoFullName: "acme/api",
      runtime: "node",
      deploymentMode: "compose",
      composeFilePath: "ops/compose.yml",
      composeService: "web",
      containerPort: 8080,
      port: 3202,
    });
    expect(repoProject.prebuiltImage).toBeNull();

    const updated = await updateProject(userId, repoProject.id, {
      prebuiltImage: "registry.example.com/acme/api:v2",
      buildLocation: "github",
      autoDeploy: true,
    });

    expect(updated).toMatchObject({
      repoUrl: "docker://registry.example.com/acme/api:v2",
      sourceProvider: "generic",
      repoFullName: null,
      prebuiltImage: "registry.example.com/acme/api:v2",
      composeFilePath: "ops/compose.yml",
      composeService: "web",
      buildLocation: "container",
      autoDeploy: false,
    });
  });

  it("requires a repository URL when clearing the prebuilt image", async () => {
    const project = await createProject(userId, {
      serverId,
      name: "Clear Image",
      slug: "clear-image",
      runtime: "node",
      deploymentMode: "compose",
      prebuiltImage: "nginx:1.27",
      port: 3203,
    });

    await expect(updateProject(userId, project.id, { prebuiltImage: null })).rejects.toMatchObject({ status: 400 });
  });

  it("generates a Compose file with the image, restart policy, pull policy and container port", () => {
    const file = generatePrebuiltCompose("ghcr.io/acme/api:v1", 8080, "web");
    expect(file).toContain('image: "ghcr.io/acme/api:v1"');
    expect(file).toContain("restart: unless-stopped");
    expect(file).toContain("pull_policy: missing");
    expect(file).toContain('expose:\n      - "8080"');
    // An image app's own pull policy, in Compose's words.
    expect(generatePrebuiltCompose("nginx:1.27", 80, "app", "always")).toContain("pull_policy: always");
    expect(generatePrebuiltCompose("nginx:1.27", 80, "app", "cached")).toContain("pull_policy: never");
  });

  it("runs an image app's image and a Compose project's prebuilt image, and builds everything else", () => {
    const row = { imageRef: "nginx:1.27", prebuiltImage: "ghcr.io/acme/api:v1" };
    expect(registryImageOf({ ...row, deploymentMode: "image" })).toBe("nginx:1.27");
    expect(registryImageOf({ ...row, deploymentMode: "compose" })).toBe("ghcr.io/acme/api:v1");
    expect(registryImageOf({ ...row, deploymentMode: "dockerfile" })).toBeNull();
    expect(registryImageOf({ ...row, deploymentMode: "native" })).toBeNull();
  });

  it("leaves repository Compose input and image selection unchanged", () => {
    const repositoryCompose = {
      name: "egg-repo-compose",
      services: { web: { image: "registry.example.com/acme/repo:v3", ports: [] } },
      networks: { default: { name: "egg-repo-compose_default", driver: "bridge" } },
    };

    expect(validateResolvedCompose(repositoryCompose, {
      service: "web",
      containerPort: 8080,
      project: "egg-repo-compose",
    }).errors).toEqual([]);
    expect(composeMainImage(repositoryCompose, "web")).toBe("registry.example.com/acme/repo:v3");
    expect(repositoryCompose.services.web.image).toBe("registry.example.com/acme/repo:v3");
  });
});
