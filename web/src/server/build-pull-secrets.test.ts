import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { createProject } from "@/server/projects";
import { setRegistryCredentialForUser } from "@/server/registry-credentials";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import { detectRegistryHosts, MAX_BUILD_REGISTRY_HOSTS, MAX_REGISTRY_SCAN_CHARS, planPullAuth } from "@/server/build-pull-secrets";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let owner: Awaited<ReturnType<typeof upsertUser>>;
let project: Awaited<ReturnType<typeof createProject>>;

beforeAll(async () => {
  ctx = await useFreshDb();
  owner = await upsertUser({ id: "build-pull-owner", name: "Owner", email: null, slackId: null });
  const server = await createServer(owner.id, "build-pull-nest");
  project = await createProject(owner.id, {
    serverId: server.id,
    name: "Build pull auth",
    repoUrl: "https://github.com/example/build-pull-auth",
    runtime: "node",
    port: 4321,
  });
});

afterAll(async () => ctx.cleanup());

beforeEach(async () => {
  await ctx.db.delete(schema.projectRegistryCredentials);
});

describe("build pull registry detection", () => {
  it("defaults library images to Docker Hub and detects explicit Dockerfile registries", () => {
    expect(
      detectRegistryHosts([
        "FROM nginx",
        "FROM nginx:1.27 AS base",
        "FROM --platform=linux/amd64 ghcr.io/owner/name:latest AS build",
        "FROM registry.example.com:5000/team/app:2 AS app",
      ].join("\n"))
    ).toEqual(["docker.io", "ghcr.io", "registry.example.com:5000"]);
  });

  it("detects Compose image keys and removes YAML quotes and comments", () => {
    const compose = [
      "services:",
      "  web:",
      "    image: nginx:1.27 # public image",
      "  worker:",
      '    image: "ghcr.io/owner/worker:latest" # private image',
      "  database:",
      "    image: registry.example.com:5000/team/db:4",
    ].join("\n");

    expect(detectRegistryHosts(compose)).toEqual(["docker.io", "ghcr.io", "registry.example.com:5000"]);
  });

  it("supports continued FROM lines, deduplicates hosts, and bounds its scan and results", () => {
    expect(
      detectRegistryHosts("FROM \\\n        --platform=linux/amd64 ghcr.io/owner/base:latest\nFROM ghcr.io/owner/app:latest")
    ).toEqual(["ghcr.io"]);

    const tooManyHosts = Array.from({ length: MAX_BUILD_REGISTRY_HOSTS + 2 }, (_, i) => `FROM reg${i}.example/app`).join("\n");
    expect(detectRegistryHosts(tooManyHosts)).toHaveLength(MAX_BUILD_REGISTRY_HOSTS);

    const beyondScanLimit = `${"#".repeat(MAX_REGISTRY_SCAN_CHARS)}\nFROM ghcr.io/owner/private:latest`;
    expect(detectRegistryHosts(beyondScanLimit)).toEqual([]);
  });
});

describe("build pull auth planning", () => {
  it("puts secrets in stdin only and plans one logout per matching registry", async () => {
    const ghcrSecret = "ghcr-build-pull-secret-9f2c81d4";
    const quaySecret = "quay-build-pull-secret-7b6a5d4c";
    await setRegistryCredentialForUser(owner.id, project.id, { registry: "ghcr.io", username: "robot-ghcr", secret: ghcrSecret });
    await setRegistryCredentialForUser(owner.id, project.id, { registry: "quay.io", username: "robot-quay", secret: quaySecret });

    const plan = await planPullAuth(
      project,
      ["FROM ghcr.io/example/private:latest", "services:", "  queue:", "    image: quay.io/example/queue:1"].join("\n")
    );

    expect(plan.beforeBuild).toHaveLength(2);
    expect(plan.beforeBuild.map(({ host }) => host)).toEqual(["ghcr.io", "quay.io"]);
    expect(plan.beforeBuild.map(({ stdin }) => stdin)).toEqual([ghcrSecret, quaySecret]);
    expect(plan.beforeBuild.every(({ command }) => command.includes("docker login"))).toBe(true);
    for (const command of [...plan.beforeBuild, ...plan.afterBuild].map(({ command }) => command)) {
      expect(command).not.toContain(ghcrSecret);
      expect(command).not.toContain(quaySecret);
    }
    expect(plan.beforeBuild.every(({ command }) => command.includes("--password-stdin"))).toBe(true);
    expect(plan.afterBuild.every(({ command }) => command.includes("docker logout"))).toBe(true);
    expect(plan.afterBuild.map(({ host }) => host)).toEqual(["ghcr.io", "quay.io"]);
  });

  it("returns an empty plan when no detected registry has a saved credential", async () => {
    await setRegistryCredentialForUser(owner.id, project.id, {
      registry: "ghcr.io",
      username: "robot",
      secret: "ghcr-only-secret",
    });

    expect(await planPullAuth(project, "FROM quay.io/example/private:latest")).toEqual({ beforeBuild: [], afterBuild: [] });
  });
});
