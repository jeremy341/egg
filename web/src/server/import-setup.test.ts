import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { probeProblem } from "@/server/adoption-import";
import { upsertUser } from "@/server/auth/session";
import { newId } from "@/server/crypto";
import { schema } from "@/server/db";
import { findRunningApp, importBlocker, importIsExecuting, importPlanStatus, listImportPreviews, listImportProjects } from "@/server/import-setup";
import { createProject, deployBranch } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

const native = { workloadKind: "web", deploymentMode: "native", runtime: "node", repoFullName: null, repoUrl: "https://github.com/example/app" } as const;

describe("importBlocker", () => {
  it("allows a GitHub web project without a production release and names every other refusal", () => {
    expect(importBlocker(native, false)).toBeNull();
    expect(importBlocker(native, true)).toMatch(/production release/);
    expect(importBlocker({ ...native, workloadKind: "worker" }, false)).toMatch(/workers/);
    expect(importBlocker({ ...native, deploymentMode: "compose" }, false)).toMatch(/Compose/);
    expect(importBlocker({ ...native, runtime: "python" }, false)).toMatch(/Python/);
    expect(importBlocker({ ...native, repoUrl: "https://gitlab.com/example/app" }, false)).toMatch(/GitHub/);
  });
});

describe("probeProblem", () => {
  it("explains each exit code of the probe and says nothing was changed", () => {
    for (let code = 31; code <= 45; code++) {
      expect(probeProblem(code, "blog.service", 3000), String(code)).toContain("Nothing was changed.");
    }
    expect(probeProblem(37, "blog.service", 3000)).toContain("environment file");
    expect(probeProblem(42, "blog.service", 3000)).toContain("port 3000");
    expect(probeProblem(1, "blog.service", 3000)).toContain("PM2");
    expect(probeProblem(null, "blog.service", 3000)).toContain("PM2");
  });
});

/** What the read-only probe prints: one service of the user, one of Egg, one for another folder, and a port. */
const PROBE = [
  "home=/home/user",
  "OWN\tnot-found\t0\t",
  "ports_format=ss",
  'PORT\tLISTEN 0 511 0.0.0.0:3000 0.0.0.0:* users:(("node",pid=12,fd=3))',
  "WUNIT\told.service\tinactive\tapps/old\t1\t0",
  "WUNIT\tblog.service\tactive\tapps/blog\t1\t0",
  "WUNIT\tegg-other.service\tactive\tapps/blog\t1\t0",
  "WUNIT\tstray.service\tactive\t.egg/import-app/x\t0\t1",
  "END=1",
].join("\n");

describe("guided import reads", () => {
  let ctx: Awaited<ReturnType<typeof useFreshDb>>;
  let owner: string;
  let stranger: string;
  let serverId: string;
  let projectId: string;

  beforeAll(async () => {
    ctx = await useFreshDb();
    owner = (await upsertUser({ id: "import-owner", name: "Owner", email: null, slackId: null })).id;
    stranger = (await upsertUser({ id: "import-stranger", name: "Stranger", email: null, slackId: null })).id;
    serverId = (await createServer(owner, "import-owner", { host: "127.0.0.1", port: 1 })).id;
    projectId = (await createProject(owner, { serverId, name: "Import App", repoUrl: native.repoUrl, runtime: "node", port: 3000, adopted: true })).id;
  });
  afterAll(() => ctx.cleanup());

  const run = (stdout: string) => (async (_server: unknown, work: (session: never) => Promise<unknown>) =>
    work({ script: async () => ({ code: 0, stdout, stderr: "" }) } as never)) as never;

  it("lists only services the user made for this repository, running ones first", async () => {
    expect(await findRunningApp(owner, projectId, run(PROBE))).toEqual({
      services: [
        { unit: "blog.service", running: true, folder: "apps/blog" },
        { unit: "old.service", running: false, folder: "apps/old" },
      ],
      portInUse: true,
    });
  });

  it("turns a cut-off answer into a plain error and refuses another account before connecting", async () => {
    await expect(findRunningApp(owner, projectId, run("home=/home/user"))).rejects.toMatchObject({ status: 502 });
    let connected = false;
    const spy = (async () => { connected = true; }) as never;
    await expect(findRunningApp(stranger, projectId, spy)).rejects.toMatchObject({ status: 404 });
    expect(connected).toBe(false);
  });

  it("offers a ready preview, and stops offering the project once it has a production release", async () => {
    const ready = await deployBranch(owner, projectId, "egg-import");
    const building = await deployBranch(owner, projectId, "other");
    expect(ready.env).toBe("preview");
    await ctx.db.update(schema.deployments).set({ state: "ready", commitSha: "a".repeat(40) }).where(eq(schema.deployments.id, ready.id));
    const previews = await listImportPreviews(owner, projectId);
    expect(previews.find((p) => p.id === ready.id)).toMatchObject({ branch: "egg-import", state: "ready", sha: "a".repeat(40) });
    expect(previews.find((p) => p.id === building.id)).toMatchObject({ state: "working" });
    expect((await listImportProjects(owner, serverId)).map((p) => p.blocked)).toEqual([null]);

    const live = await deployBranch(owner, projectId);
    await ctx.db.update(schema.deployments).set({ state: "ready", isCurrent: true }).where(eq(schema.deployments.id, live.id));
    expect((await listImportProjects(owner, serverId))[0].blocked).toMatch(/production release/);
    await expect(listImportProjects(stranger, serverId)).rejects.toMatchObject({ status: 404 });
    await expect(listImportPreviews(stranger, projectId)).rejects.toMatchObject({ status: 404 });
  });

  it("reports a plan's state to its owner only, without the encrypted payload", async () => {
    const id = newId();
    const now = new Date();
    await ctx.db.insert(schema.adoptionPlans).values({ id, userId: owner, projectId, payloadEnc: "sealed-payload", state: "executing", createdAt: now, expiresAt: now });
    const status = await importPlanStatus(owner, projectId, id);
    expect(status).toEqual({ state: "executing", error: null, expiresAt: expect.any(String) });
    expect(JSON.stringify(status)).not.toContain("sealed-payload");
    expect(await importIsExecuting(owner, projectId)).toBe(true);
    await expect(importPlanStatus(stranger, projectId, id)).rejects.toMatchObject({ status: 404 });
    await expect(importPlanStatus(owner, projectId, newId())).rejects.toMatchObject({ status: 404 });
  });
});
