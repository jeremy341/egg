import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { ZodError } from "zod";
import { upsertUser } from "@/server/auth/session";
import { resetConfigForTests } from "@/server/config";
import { newId, open } from "@/server/crypto";
import { schema } from "@/server/db";
import { runDeployJob, type PipelineDeps } from "@/server/deploy/pipeline";
import { installJob, dockerJobCommand, jobServiceFile, jobTimerFile, jobUnits } from "@/server/deploy/jobs-remote";
import { serverDiscriminator, unitName } from "@/server/deploy/layout";
import { parseSchedule } from "@/lib/cron-schedule";
import { createProject, deployBranch, type ProjectRow } from "@/server/projects";
import { removeProjectFromServer } from "@/server/runtime-info";
import {
  MAX_JOBS_PER_PROJECT,
  createJob,
  deleteJob,
  fetchJobLogs,
  fetchJobStatuses,
  jobUnitNames,
  listJobs,
  parseJobStatuses,
  runJob,
  updateJob,
} from "@/server/scheduled-jobs";
import { connectToServer, createServer, getServerForUser, type ServerRow } from "@/server/servers";
import { NestSession, shellQuote } from "@/server/ssh/connection";
import { fakeBuilder, freePort, containerReadyFacts, installFakeContainerBuild, installFakeSystemd, nodeApp } from "@/server/test/fake-nest";
import { useFreshDb } from "@/server/test/db";
import { linuxTestHostAvailable, startMockSsh, type MockSsh } from "@/server/test/mock-ssh";

describe("parseJobStatuses", () => {
  const ids = ["a", "b", "c", "d"];
  const output = [
    "J0_LoadState=loaded", "J0_ActiveState=inactive", "J0_Result=success", "J0_ExecMainStatus=0",
    "J0_TimerActiveState=active", "J0_LastEnd=1794571200",
    "J1_LoadState=loaded", "J1_ActiveState=failed", "J1_Result=exit-code", "J1_ExecMainStatus=3",
    "J1_TimerActiveState=active", "J1_LastEnd=1794571260",
    "J2_LoadState=not-found", "J2_ActiveState=inactive",
    "J3_LoadState=loaded", "J3_ActiveState=activating", "J3_Result=success", "J3_TimerActiveState=inactive",
  ].join("\n");

  it("tells ok, failed, missing and running apart", () => {
    const [ok, failed, missing, running] = parseJobStatuses(output, ids);
    expect(ok).toMatchObject({ state: "ok", exitCode: null, armed: true, lastEndedAt: new Date(1794571200 * 1000).toISOString() });
    expect(failed).toMatchObject({ state: "failed", exitCode: 3, armed: true });
    expect(missing).toMatchObject({ state: "missing", armed: false });
    expect(running).toMatchObject({ state: "running", armed: false });
  });

  it("says never for a job that has not run and copes with garbage", () => {
    expect(parseJobStatuses("J0_LoadState=loaded\nJ0_ActiveState=inactive\nJ0_Result=success\nJ0_TimerActiveState=active", ["x"])[0]).toMatchObject({
      state: "never",
      lastEndedAt: null,
    });
    expect(parseJobStatuses("nonsense\nJ9_X=1", ["x"])[0].state).toBe("missing");
    expect(parseJobStatuses("", [])).toEqual([]);
  });
});

describe("job unit files", () => {
  const id = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
  const base = { slug: "demo", jobId: id, name: "Nightly clean-up", home: "/home/sam-r" };

  it("names the units after the project and the job", () => {
    expect(jobUnits("demo", id)).toEqual({ service: "egg-demo-job-0f1e2d3c.service", timer: "egg-demo-job-0f1e2d3c.timer" });
    expect(() => jobUnits("demo", "../../etc")).toThrow();
  });

  it("writes a oneshot service that runs in the current release with the app's variables", () => {
    const file = jobServiceFile({ ...base, command: "node scripts/prune.js --days 30" });
    expect(file.split("\n")[0]).toBe(`# egg:managed project=demo job=${id}`);
    expect(file).toContain("Type=oneshot");
    expect(file).toContain("WorkingDirectory=/home/sam-r/.egg/demo/current");
    expect(file).toContain("EnvironmentFile=-/home/sam-r/.egg/demo/current.env");
    expect(file).toContain('ExecStart=/bin/bash -lc "node scripts/prune.js --days 30"');
    expect(file).toContain("TimeoutStartSec=1800");
    expect(file).toContain("OOMScoreAdjust=500");
  });

  it("escapes systemd's own syntax in the command", () => {
    const file = jobServiceFile({ ...base, command: 'echo "$HOME" 100%' });
    expect(file).toContain('ExecStart=/bin/bash -lc "echo \\"$$HOME\\" 100%%"');
  });

  it("runs a container project's job inside the container, without expanding the command before it", () => {
    const command = 'psql "$POSTGRES_PASSWORD" && echo $(whoami)';
    const inner = dockerJobCommand({ slug: "demo", containerPort: 8080, command });
    expect(inner).toBe(`docker exec -e PORT=8080 'egg-demo' sh -lc 'psql "$POSTGRES_PASSWORD" && echo $(whoami)'`);
    const quoted = dockerJobCommand({ slug: "demo", containerPort: 3000, command: "echo 'done'" });
    expect(quoted).toBe(`docker exec -e PORT=3000 'egg-demo' sh -lc ${shellQuote("echo 'done'")}`);
    const file = jobServiceFile({ ...base, command: inner });
    const line = file.split("\n").find((l) => l.startsWith("ExecStart="));
    // The unit's login shell hands the command to the container unread: the doubled
    // dollars are systemd's own escaping of the ones the container's shell will see.
    const expected = `ExecStart=/bin/bash -lc ${JSON.stringify(`docker exec -e PORT=8080 'egg-demo' sh -lc 'psql "$$POSTGRES_PASSWORD" && echo $$(whoami)'`)}`;
    expect(line).toBe(expected);
  });

  it("writes a timer in UTC that does not catch up after downtime", () => {
    const file = jobTimerFile({ ...base, schedule: parseSchedule("30 3 * * *") });
    expect(file).toContain("OnCalendar=*-*-* 03:30:00 UTC");
    expect(file).toContain("Persistent=false");
    expect(file).toContain("Unit=egg-demo-job-0f1e2d3c.service");
    expect(file).toContain("WantedBy=timers.target");
  });
});

describe.skipIf(!linuxTestHostAvailable())("scheduled jobs on a mock Nest", () => {
  let ctx: Awaited<ReturnType<typeof useFreshDb>>;
  let mock: MockSsh;
  let userId: string;
  let server: ServerRow;
  let scope = "";
  let project: ProjectRow;
  let idle: ProjectRow;
  let deps: PipelineDeps;
  let unitDir: string;

  async function sh(command: string) {
    const s = await NestSession.connect({
      host: "127.0.0.1",
      port: mock.port,
      username: "sam-r",
      privateKey: open(server.privateKeyEnc, `server:${server.id}`),
    });
    try {
      return (await s.exec(command)).stdout.trim();
    } finally {
      s.close();
    }
  }

  const unitFiles = async () => (await sh(`ls ${unitDir} | grep -v '^.keep$' || true`)).split(/\s+/).filter(Boolean);

  beforeAll(async () => {
    ctx = await useFreshDb();
    userId = (await upsertUser({ id: "u1", name: "Sam", email: null, slackId: null })).id;
    server = await createServer(userId, "sam-r", { host: "127.0.0.1", port: 1 });
    mock = await startMockSsh({ authorizedKeys: [server.publicKey] });
    installFakeSystemd(mock);
    installFakeContainerBuild(mock);
    unitDir = `${mock.home.replace(/\\/g, "/")}/units`;
    process.env.UNIT_DIR = unitDir;
    resetConfigForTests();
    await ctx.db.update(schema.servers).set({ port: mock.port, hostKeyFingerprint: mock.hostKeyFingerprint }).where(eq(schema.servers.id, server.id));
    server = await getServerForUser(userId, server.id);
    scope = serverDiscriminator(server.id);

    const base = { serverId: server.id, repoUrl: "https://github.com/example/demo", runtime: "node" as const };
    project = await createProject(userId, { ...base, name: "Jobs App", startCommand: "node server.js", port: await freePort() });
    idle = await createProject(userId, { ...base, name: "Never Deployed", startCommand: "node server.js", port: await freePort() });
    deps = {
      preflight: () => async () => containerReadyFacts,
      lockPollMs: 50,
      sourceBuild: fakeBuilder(() => nodeApp("v1")),
      connect: connectToServer,
      unitDir,
      healthTimeoutSeconds: 8,
    };
  });

  afterAll(async () => {
    delete process.env.UNIT_DIR;
    resetConfigForTests();
    for (const unit of await unitFiles()) await sh(`systemctl stop ${unit}`).catch(() => {});
    await mock.stop();
    await ctx.cleanup();
  });

  const nightly = { name: "Nightly report", schedule: "30 3 * * *", command: "echo hello-from-job && pwd" };

  it("refuses to add a job before the first deployment", async () => {
    await expect(createJob(userId, idle.id, nightly)).rejects.toMatchObject({ status: 409, code: "not_deployed" });
    expect(await listJobs(userId, idle.id)).toEqual([]);
    expect(await unitFiles()).toEqual([]);
  });

  it("checks the input before it touches the container", async () => {
    await expect(createJob(userId, project.id, { ...nightly, schedule: "* * * * *" })).rejects.toMatchObject({ status: 400 });
    await expect(createJob(userId, project.id, { ...nightly, schedule: "0 0 1 * 1" })).rejects.toMatchObject({ status: 400 });
    await expect(createJob(userId, project.id, { ...nightly, command: "echo a\necho b" })).rejects.toBeInstanceOf(ZodError);
    await expect(createJob(userId, project.id, { ...nightly, command: "  " })).rejects.toBeInstanceOf(ZodError);
    await expect(createJob(userId, project.id, { ...nightly, name: "bad;name" })).rejects.toBeInstanceOf(ZodError);
    expect(await unitFiles()).toEqual([]);
  });

  it("installs a timer and a service for a new job and shows when it runs next", async () => {
    const dep = await deployBranch(userId, project.id);
    await runDeployJob(dep.id, deps);

    // Existing installs can still have the old environment file inside current/.
    // Job installation performs the migration before writing its unit.
    const projectDir = `${mock.home}/.egg/${project.slug}`;
    await sh(`mv '${projectDir}/env/${dep.releaseId}.env' '${projectDir}/releases/${dep.releaseId}/.env'
printf 'LEGACY="kept"\\n' > '${projectDir}/releases/${dep.releaseId}/.env'
rm '${projectDir}/current.env'
sed -i 's|EnvironmentFile=${projectDir}/current.env|EnvironmentFile=${projectDir}/current/.env|' '${unitDir}/${unitName(project.slug, undefined, scope)}'`);

    const job = await createJob(userId, project.id, nightly);
    expect(job).toMatchObject({ name: "Nightly report", schedule: "30 3 * * *", enabled: true });
    expect(job.description).toBeTruthy();
    expect(new Date(job.nextRunAt!).getUTCHours()).toBe(3);
    expect(new Date(job.nextRunAt!).getUTCMinutes()).toBe(30);

    const files = await unitFiles();
    const { service, timer } = jobUnits(project.slug, job.id, scope);
    expect(files).toEqual(expect.arrayContaining([service, timer]));
    expect(await sh(`cat ${unitDir}/${timer}`)).toContain("OnCalendar=*-*-* 03:30:00 UTC");
    const migrated = await sh(`cat '${projectDir}/env/${dep.releaseId}.env'`);
    expect(migrated).toContain('LEGACY="kept"');
    expect(await sh(`readlink '${projectDir}/current.env'`)).toBe(`${projectDir}/env/${dep.releaseId}.env`);
    expect(await sh(`test ! -e '${projectDir}/releases/${dep.releaseId}/.env' && grep -F 'EnvironmentFile=${projectDir}/current.env' '${unitDir}/${unitName(project.slug, undefined, scope)}' && grep -F 'EnvironmentFile=-${projectDir}/current.env' '${unitDir}/${service}'`)).toContain("EnvironmentFile");

    const [status] = await fetchJobStatuses(userId, project.id);
    expect(status).toMatchObject({ id: job.id, state: "never", armed: true, lastEndedAt: null });
  });

  it("reads job statuses with a single command on the container", async () => {
    const before = mock.commands.length;
    await fetchJobStatuses(userId, project.id);
    expect(mock.commands.length - before).toBe(1);
  });

  it("runs a job on demand and keeps its output and result", async () => {
    const [job] = await listJobs(userId, project.id);
    await runJob(userId, project.id, job.id);

    const [status] = await fetchJobStatuses(userId, project.id);
    expect(status.state).toBe("ok");
    expect(new Date(status.lastEndedAt!).getTime()).toBeGreaterThan(Date.now() - 60_000);

    const logs = (await fetchJobLogs(userId, project.id, job.id)).join("\n");
    expect(logs).toContain("hello-from-job");
    // It ran inside the current release, not the project's top folder.
    expect(logs).toMatch(/\.egg\/jobs-app\/(current|releases)/);
  });

  it("reports a failing job with its exit code", async () => {
    const failing = await createJob(userId, project.id, { name: "Breaks", schedule: "0 * * * *", command: "echo about-to-fail; exit 3" });
    await runJob(userId, project.id, failing.id);
    const statuses = await fetchJobStatuses(userId, project.id);
    expect(statuses.find((s) => s.id === failing.id)).toMatchObject({ state: "failed", exitCode: 3 });
    expect(statuses.find((s) => s.id !== failing.id)?.state).toBe("ok");
    await deleteJob(userId, project.id, failing.id);
  });

  it("pauses, resumes and edits a job", async () => {
    const [job] = await listJobs(userId, project.id);
    const paused = await updateJob(userId, project.id, job.id, { enabled: false });
    expect(paused).toMatchObject({ enabled: false, nextRunAt: null });
    expect((await fetchJobStatuses(userId, project.id))[0].armed).toBe(false);

    const edited = await updateJob(userId, project.id, job.id, { enabled: true, schedule: "*/15 * * * *", command: "echo changed" });
    expect(edited).toMatchObject({ enabled: true, command: "echo changed" });
    expect(edited.description).toBeTruthy();
    expect((await fetchJobStatuses(userId, project.id))[0].armed).toBe(true);
    const { timer } = jobUnits(project.slug, job.id, scope);
    expect(await sh(`grep OnCalendar ${unitDir}/${timer}`)).toContain(":00,15,30,45:00 UTC");

    await expect(updateJob(userId, project.id, job.id, { schedule: "* * * * *" })).rejects.toMatchObject({ status: 400 });
    expect((await listJobs(userId, project.id))[0].schedule).toBe("*/15 * * * *");
  });

  it("keeps jobs to the project's owner", async () => {
    const other = (await upsertUser({ id: "u2", name: "Alex", email: null, slackId: null })).id;
    const [job] = await listJobs(userId, project.id);
    await expect(listJobs(other, project.id)).rejects.toMatchObject({ status: 404 });
    await expect(createJob(other, project.id, nightly)).rejects.toMatchObject({ status: 404 });
    await expect(runJob(other, project.id, job.id)).rejects.toMatchObject({ status: 404 });
    await expect(deleteJob(other, project.id, job.id)).rejects.toMatchObject({ status: 404 });
    // A job id from another project is not found either.
    await expect(runJob(userId, idle.id, job.id)).rejects.toMatchObject({ status: 404 });
  });

  it("leaves a unit it did not write alone", async () => {
    const id = "11111111-2222-3333-4444-555555555555";
    const { service } = jobUnits(project.slug, id, scope);
    await sh(`printf '[Service]\\nExecStart=/bin/true\\n' > ${unitDir}/${service}`);
    const home = (await sh("echo $HOME")).trim();
    const script = installJob({
      home,
      slug: project.slug,
      jobId: id,
      unitDir,
      scope,
      serviceFile: "x",
      timerFile: "y",
      enabled: true,
    });
    const s = await NestSession.connect({
      host: "127.0.0.1",
      port: mock.port,
      username: "sam-r",
      privateKey: open(server.privateKeyEnc, `server:${server.id}`),
    });
    try {
      const res = await s.script(script);
      expect(res.code).toBe(30);
    } finally {
      s.close();
    }
    expect(await sh(`cat ${unitDir}/${service}`)).toContain("ExecStart=/bin/true");
    await sh(`rm -f ${unitDir}/${service}`);
  });

  it(`allows ${MAX_JOBS_PER_PROJECT} jobs per project`, async () => {
    let count = (await listJobs(userId, project.id)).length;
    while (count < MAX_JOBS_PER_PROJECT) {
      await createJob(userId, project.id, { name: `Extra ${count}`, schedule: "0 4 * * *", command: "true" });
      count++;
    }
    await expect(createJob(userId, project.id, nightly)).rejects.toMatchObject({ status: 409, code: "limit" });
  });

  it("removes a job from the container and the database", async () => {
    const jobs = await listJobs(userId, project.id);
    const gone = jobs[jobs.length - 1];
    await deleteJob(userId, project.id, gone.id);
    const { service, timer } = jobUnits(project.slug, gone.id, scope);
    expect(await unitFiles()).not.toEqual(expect.arrayContaining([service]));
    expect(await unitFiles()).not.toEqual(expect.arrayContaining([timer]));
    expect((await listJobs(userId, project.id)).map((j) => j.id)).not.toContain(gone.id);
    await expect(deleteJob(userId, project.id, gone.id)).rejects.toMatchObject({ status: 404 });
  });

  it("removes every job's units when the project is removed from the server", async () => {
    const names = await jobUnitNames(project.id, project.slug, scope);
    expect(names.length).toBeGreaterThan(0);
    // Timers come before their services, so no timer can start a job that is being removed.
    expect(names[0]).toMatch(/\.timer$/);
    expect(names[1]).toMatch(/\.service$/);
    expect(await unitFiles()).toEqual(expect.arrayContaining(names));

    await removeProjectFromServer(userId, project.id, { unitDir });
    const left = await unitFiles();
    for (const name of names) expect(left).not.toContain(name);
  });
});

/**
 * These exercise the database commit guards without a Linux shell: the mock SSH
 * host answers scripts itself, so an install can be held open while the row is
 * changed underneath it. That is the race which used to strand a live timer with
 * no row to explain it.
 */
describe("scheduled job commit races", () => {
  type ScriptResponse = { code: number; stdout: string; stderr: string };
  let ctx: Awaited<ReturnType<typeof useFreshDb>>;
  let mock: MockSsh;
  let userId: string;
  let project: ProjectRow;
  let scripts: string[];
  let hook: ((body: string) => ScriptResponse | Promise<ScriptResponse>) | null;
  let pendingGates: Array<() => void>;

  // Both scripts define the same helpers and call daemon-reload; these literals are
  // only printed by the final line of an install and by a removal's ownership guard.
  const isInstall = (body: string) => body.includes('echo "Installed ');
  const isRemove = (body: string) => body.includes("or before jobs carried their id");

  function defaultResponse(body: string): ScriptResponse {
    if (body.includes('echo "uid=$(id -u)"')) {
      return { code: 0, stdout: "uid=0\nhome=/home/jobs\nsystemd_state=running\n", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  }

  async function addJob(name = "Race job") {
    const now = new Date();
    const row = {
      id: newId(),
      projectId: project.id,
      name,
      schedule: "30 3 * * *",
      command: "true",
      enabled: true,
      createdAt: now,
      updatedAt: now,
    };
    await ctx.db.insert(schema.scheduledJobs).values(row);
    return row;
  }

  function gatedScript(match: (body: string) => boolean) {
    let sawScript!: () => void;
    const seen = new Promise<void>((resolve) => {
      sawScript = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    pendingGates.push(release);
    hook = async (body) => {
      if (match(body)) {
        sawScript();
        await gate;
      }
      return defaultResponse(body);
    };
    return { seen, release };
  }

  beforeAll(async () => {
    ctx = await useFreshDb();
    userId = (await upsertUser({ id: "race-user", name: "Race", email: null, slackId: null })).id;
    const server = await createServer(userId, "jobs-race", { host: "127.0.0.1", port: 1 });
    scripts = [];
    hook = null;
    pendingGates = [];
    mock = await startMockSsh({
      authorizedKeys: [server.publicKey],
      handler: async (_command, stdin) => {
        const body = stdin.toString();
        scripts.push(body);
        return hook ? hook(body) : defaultResponse(body);
      },
    });
    await ctx.db
      .update(schema.servers)
      .set({ port: mock.port, hostKeyFingerprint: mock.hostKeyFingerprint })
      .where(eq(schema.servers.id, server.id));
    process.env.UNIT_DIR = "/egg-fake-units";
    resetConfigForTests();
    project = await createProject(userId, {
      serverId: server.id,
      repoUrl: "https://github.com/example/race",
      runtime: "node",
      name: "Race App",
      startCommand: "node server.js",
      port: 3210,
    });
  });

  beforeEach(() => {
    scripts = [];
    hook = null;
    pendingGates = [];
  });

  afterEach(async () => {
    hook = null;
    // Never strand a gated script: a failed assertion must not keep a session open.
    for (const release of pendingGates) release();
    pendingGates = [];
    await ctx.db.delete(schema.scheduledJobs);
  });

  afterAll(async () => {
    delete process.env.UNIT_DIR;
    resetConfigForTests();
    await mock.stop();
    await ctx.cleanup();
  });

  it("reads every job's status in one command", async () => {
    await addJob("Status only");
    await fetchJobStatuses(userId, project.id);
    expect(scripts).toHaveLength(1);
  });

  it("does not commit an update whose row changed during the remote install", async () => {
    const row = await addJob();
    const install = gatedScript(isInstall);
    const updating = updateJob(userId, project.id, row.id, { name: "Renamed" });
    await install.seen;

    // A competing writer bumps the version while the container call is in flight.
    await ctx.db
      .update(schema.scheduledJobs)
      .set({ updatedAt: new Date(Date.now() + 10_000) })
      .where(eq(schema.scheduledJobs.id, row.id));
    install.release();

    await expect(updating).rejects.toMatchObject({ status: 409, code: "conflict" });
    // The container is put back in step with the row that actually won the race.
    expect(scripts.filter(isInstall)).toHaveLength(2);
    const after = await ctx.db.select().from(schema.scheduledJobs).where(eq(schema.scheduledJobs.id, row.id)).get();
    expect(after?.name).toBe("Race job");
  });

  it("removes the timer when the row disappeared during a remote install", async () => {
    const row = await addJob();
    const install = gatedScript(isInstall);
    const updating = updateJob(userId, project.id, row.id, { name: "Renamed" });
    await install.seen;

    await ctx.db.delete(schema.scheduledJobs).where(eq(schema.scheduledJobs.id, row.id));
    install.release();

    await expect(updating).rejects.toMatchObject({ status: 409, code: "conflict" });
    expect(scripts.some(isRemove)).toBe(true);
    expect(await listJobs(userId, project.id)).toEqual([]);
  });

  it("restores the units when a delete's row changed during the remote removal", async () => {
    const row = await addJob();
    const remove = gatedScript(isRemove);
    const deleting = deleteJob(userId, project.id, row.id);
    await remove.seen;

    await ctx.db
      .update(schema.scheduledJobs)
      .set({ updatedAt: new Date(Date.now() + 10_000), name: "Competing" })
      .where(eq(schema.scheduledJobs.id, row.id));
    remove.release();

    await expect(deleting).rejects.toMatchObject({ status: 409, code: "conflict" });
    expect(scripts.filter(isInstall)).toHaveLength(1);
    const after = await ctx.db.select().from(schema.scheduledJobs).where(eq(schema.scheduledJobs.id, row.id)).get();
    expect(after?.name).toBe("Competing");
  });

  it("serialises an install against a delete of the same job", async () => {
    const row = await addJob();
    const install = gatedScript(isInstall);
    const updating = updateJob(userId, project.id, row.id, { name: "Renamed" });
    await install.seen;

    const deleting = deleteJob(userId, project.id, row.id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The delete must not reach the container while the update holds the job lock.
    expect(scripts.some(isRemove)).toBe(false);

    install.release();
    await updating;
    await deleting;
    expect(scripts.filter(isRemove)).toHaveLength(1);
    expect(await listJobs(userId, project.id)).toEqual([]);
  });

  const failed = { code: 1, stdout: "", stderr: "systemctl refused" };
  const newJob = { name: "Half made", schedule: "0 4 * * *", command: "true" };

  it("removes the units of a create that failed partway through its install", async () => {
    hook = (body) => (isInstall(body) ? failed : defaultResponse(body));
    await expect(createJob(userId, project.id, newJob)).rejects.toMatchObject({ status: 502 });
    expect(scripts.filter(isRemove)).toHaveLength(1);
  });

  it("names the units left behind when a failed create cannot be undone", async () => {
    hook = (body) => (isInstall(body) || isRemove(body) ? failed : defaultResponse(body));
    await expect(createJob(userId, project.id, newJob)).rejects.toThrow(/systemctl refused.*could not remove.*\.timer/);
    expect(await listJobs(userId, project.id)).toEqual([]);
  });

  it("puts the saved job back when an update fails partway through its install", async () => {
    const row = await addJob();
    let installs = 0;
    hook = (body) => (isInstall(body) && installs++ === 0 ? failed : defaultResponse(body));
    const err = await updateJob(userId, project.id, row.id, { name: "Renamed" }).catch((e: Error) => e);
    expect(err).toMatchObject({ status: 502 });
    expect((err as Error).message).not.toContain("previous settings");
    expect(scripts.filter(isInstall)).toHaveLength(2);
  });

  it("puts the saved job back when the database refuses the update, and says if it cannot", async () => {
    const row = await addJob();
    await ctx.db.run(sql.raw("CREATE TRIGGER egg_test_jobs BEFORE UPDATE ON scheduled_jobs BEGIN SELECT RAISE(ABORT, 'no write'); END"));
    try {
      await expect(updateJob(userId, project.id, row.id, { name: "Renamed" })).rejects.toThrow();
      expect(scripts.filter(isInstall)).toHaveLength(2);
      let installs = 0;
      hook = (body) => (isInstall(body) && installs++ === 1 ? failed : defaultResponse(body));
      await expect(updateJob(userId, project.id, row.id, { name: "Renamed" })).rejects.toThrow(/could not put the previous settings back/);
    } finally {
      await ctx.db.run(sql`DROP TRIGGER egg_test_jobs`);
    }
  });

  it("rechecks the job cap after a slow install and removes the timer if the last slot was taken", async () => {
    for (let i = 0; i < MAX_JOBS_PER_PROJECT - 1; i++) await addJob(`Filler ${i}`);
    const install = gatedScript(isInstall);
    const creating = createJob(userId, project.id, { name: "Too late", schedule: "0 4 * * *", command: "true" });
    await install.seen;

    await addJob("Competing last slot");
    install.release();

    await expect(creating).rejects.toMatchObject({ status: 409, code: "limit" });
    expect(scripts.some(isRemove)).toBe(true);
    expect((await listJobs(userId, project.id)).length).toBe(MAX_JOBS_PER_PROJECT);
  });
});
