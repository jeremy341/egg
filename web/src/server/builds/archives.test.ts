import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { upsertUser } from "@/server/auth/session";
import { resetConfigForTests } from "@/server/config";
import { acceptArchiveUpload, receiveUploadedArchive } from "@/server/builds/archives";
import { readUpload, uploadsDir } from "@/server/builds/uploads";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import { rawTarGz, sha256Of, type RawEntry } from "@/server/test/raw-tar";
import { schema } from "@/server/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let work: string;
let user: Awaited<ReturnType<typeof upsertUser>>;
let serverId: string;
let port = 5200;
let serial = 0;

async function archiveProject() {
  serial += 1;
  return createProject(user.id, {
    serverId,
    name: "Archive" + serial,
    repoUrl: "https://github.com/example/demo",
    runtime: "node",
    port: port++,
    buildLocation: "container",
  });
}

const bodyFor = (bytes: Buffer) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });

const projectFiles = (extra: RawEntry[] = []) =>
  rawTarGz([
    { name: "package.json", content: JSON.stringify({ scripts: { build: "vite build" } }) },
    { name: "server.js", content: "process.exit(0)" },
    ...extra,
  ]);

beforeAll(async () => {
  work = mkdtempSync(path.join(tmpdir(), "egg-archive-deploy-"));
  process.env.DEPLOY_WORK_DIR = work;
  ctx = await useFreshDb();
  resetConfigForTests();
  user = await upsertUser({ id: "u-archive", name: "Ari", email: null, slackId: null });
  serverId = (await createServer(user.id, "ari-archive")).id;
});

afterAll(async () => {
  await ctx.cleanup();
  delete process.env.DEPLOY_WORK_DIR;
  resetConfigForTests();
  rmSync(work, { recursive: true, force: true });
});

describe("archive deployments", () => {
  it("rejects a body without gzip magic", async () => {
    const project = await archiveProject();
    const bytes = Buffer.from("not gzip");
    await expect(
      acceptArchiveUpload({
        userId: user.id,
        projectId: project.id,
        body: bodyFor(bytes),
        contentLength: bytes.length,
      })
    ).rejects.toMatchObject({ status: 400, code: "not_gzip" });
    const rows = await ctx.db.select().from(schema.deployments).where(eq(schema.deployments.projectId, project.id));
    expect(rows).toEqual([]);
  });

  it("rejects declared and streamed bodies over the byte cap", async () => {
    const project = await archiveProject();
    const bytes = projectFiles();
    await expect(
      acceptArchiveUpload({
        userId: user.id,
        projectId: project.id,
        body: bodyFor(bytes),
        contentLength: bytes.length,
        maxBytes: bytes.length - 1,
      })
    ).rejects.toMatchObject({ status: 413, code: "too_large" });
    await expect(
      acceptArchiveUpload({
        userId: user.id,
        projectId: project.id,
        body: bodyFor(bytes),
        contentLength: null,
        maxBytes: bytes.length - 1,
      })
    ).rejects.toMatchObject({ status: 413, code: "too_large" });
    const rows = await ctx.db.select().from(schema.deployments).where(eq(schema.deployments.projectId, project.id));
    expect(rows).toEqual([]);
  });

  it("queues one production archive deployment and attaches the hashed upload", async () => {
    const project = await archiveProject();
    const bytes = projectFiles();
    const result = await acceptArchiveUpload({
      userId: user.id,
      projectId: project.id,
      body: bodyFor(bytes),
      contentLength: bytes.length,
    });

    expect(result.deploymentId).toBeTruthy();
    const row = await ctx.db
      .select()
      .from(schema.deployments)
      .where(eq(schema.deployments.id, result.deploymentId))
      .get();
    expect(row).toMatchObject({
      source: "archive",
      env: "production",
      branch: project.productionBranch,
      commitSha: null,
    });
    expect((await readUpload(result.deploymentId))?.meta.sha256).toBe(sha256Of(bytes));
    const logs = await ctx.db
      .select()
      .from(schema.deploymentLogs)
      .where(eq(schema.deploymentLogs.deploymentId, result.deploymentId));
    expect(logs.map((entry) => entry.message)).toContain("Archive upload received (" + (bytes.length / 1e6).toFixed(1) + " MB).");
    const audit = await ctx.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, "deploy.archive"))
      .get();
    expect(audit).toMatchObject({ userId: user.id, target: project.id });
    expect(JSON.parse(audit?.meta ?? "{}")).toEqual({ bytes: bytes.length });
  });

  it("resolves the runtime spec from archive files without clearing build steps", async () => {
    const project = await archiveProject();
    const bytes = projectFiles();
    const { deploymentId } = await acceptArchiveUpload({
      userId: user.id,
      projectId: project.id,
      body: bodyFor(bytes),
      contentLength: bytes.length,
    });
    const log = { info: vi.fn(), warn: vi.fn() };
    const built = await receiveUploadedArchive({
      deploymentId,
      runtime: {
        runtime: "node",
        installCommand: null,
        buildCommand: null,
        startCommand: "node server.js",
        outputDir: null,
      },
      log,
      wait: { timeoutMs: 100, pollMs: 5 },
    });

    expect(built.commit).toEqual({ sha: null, message: "Uploaded archive", author: "" });
    expect(built.spec.buildInstall).toBe("npm install");
    expect(built.spec.buildCommand).toBe("npm run build");
    expect(built.spec.archiveRoot).toBe(".");
    expect(built.spec.excludeNodeModules).toBe(true);
    expect(built.sha256).toBe(sha256Of(bytes));
  });

  it("discards the attached upload when archive inspection fails", async () => {
    const project = await archiveProject();
    const bytes = projectFiles([{ name: "../outside.txt", content: "unsafe" }]);
    const { deploymentId } = await acceptArchiveUpload({
      userId: user.id,
      projectId: project.id,
      body: bodyFor(bytes),
      contentLength: bytes.length,
    });

    await expect(
      receiveUploadedArchive({
        deploymentId,
        runtime: {
          runtime: "node",
          installCommand: null,
          buildCommand: null,
          startCommand: null,
          outputDir: null,
        },
        log: { info: vi.fn(), warn: vi.fn() },
        wait: { timeoutMs: 100, pollMs: 5 },
      })
    ).rejects.toThrow("The uploaded archive was refused.");
    expect(await readUpload(deploymentId)).toBeNull();
    expect(existsSync(path.join(uploadsDir(), deploymentId + ".json"))).toBe(false);
    expect(existsSync(path.join(uploadsDir(), deploymentId + ".tar.gz"))).toBe(false);
  });
});
