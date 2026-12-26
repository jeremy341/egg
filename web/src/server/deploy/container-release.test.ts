import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { upsertUser } from "@/server/auth/session";
import { seal } from "@/server/crypto";
import { schema } from "@/server/db";
import { installJob } from "@/server/deploy/jobs-remote";
import { currentLink, releaseDir, serverDiscriminator } from "@/server/deploy/layout";
import { runDeployJob, runRollbackJob, type PipelineDeps } from "@/server/deploy/pipeline";
import { dockerActivationScript, dockerComposeConfigScript, dockerCreateCommand } from "@/server/deploy/remote";
import { resolveRuntime } from "@/server/deploy/runtime";
import { createProject, enqueueDeployment } from "@/server/projects";
import { createRegistryCredential } from "@/server/registry";
import { createServer } from "@/server/servers";
import { NestSession } from "@/server/ssh/connection";
import { generateEd25519Pair } from "@/server/ssh/keys";
import { useFreshDb } from "@/server/test/db";
import { containerReadyFacts } from "@/server/test/fake-nest";
import { linuxTestHostAvailable, startMockSsh, type MockSsh } from "@/server/test/mock-ssh";

const RELEASE = "11111111-2222-3333-4444-555555555555";
const RESOLVED_COMPOSE = JSON.stringify({ services: { web: { image: "nginx:1.27" }, app: { image: "nginx:1.27" } } });

/** Containers are files named after them, which is enough for create, rm and rename to collide as Docker's do. */
const FAKE_DOCKER = `
d="$HOME/.containers"; mkdir -p "$d"
case "$1" in
  container) [ -e "$d/$3" ] ;;
  create) name=""; while [ $# -gt 0 ]; do [ "$1" = --name ] && name="$2"; shift; done
    [ -e "$d/$name" ] && { echo "Conflict. The container name is already in use." >&2; exit 1; }
    touch "$d/$name" ;;
  rm) for a in "$@"; do case "$a" in rm|-*) ;; *) rm -f "$d/$a" ;; esac; done ;;
  rename) mv "$d/$2" "$d/$3" ;;
  compose) case "$*" in *json*) echo '{}' ;; *) cat "$HOME/canonical.yaml" ;; esac ;;
esac
`;

// Every command on the mock container is a wsl.exe process on Windows, which is slow to start on a busy machine.
describe.skipIf(!linuxTestHostAvailable())("switching a container release", { timeout: 120_000 }, () => {
  let mock: MockSsh;
  let session: NestSession;

  beforeAll(async () => {
    const key = generateEd25519Pair();
    mock = await startMockSsh({ authorizedKeys: [key.public] });
    mock.addShim("docker", FAKE_DOCKER);
    mock.addShim("systemctl", "exit 0\n");
    session = await NestSession.connect({ host: "127.0.0.1", port: mock.port, username: "sam", privateKey: key.private });
    await session.script(`mkdir -p '${releaseDir(mock.home, "game", RELEASE)}' "$HOME/units"`);
  });

  afterAll(async () => {
    session?.close();
    await mock?.stop();
  });

  const activate = () => {
    const create = dockerCreateCommand({
      container: "egg-game",
      image: "egg-game:11111111",
      envFile: "/tmp/none.env",
      hostPort: null,
      containerPort: null,
    });
    return session.script(dockerActivationScript({
      unit: "egg-game.service",
      container: "egg-game",
      candidate: "egg-game-next",
      create,
      release: { home: mock.home, slug: "game", releaseId: RELEASE },
    }));
  };

  it.each([
    ["a tag", "services:\n  web:\n    image: !include other.yml\n"],
    ["an anchor", "services:\n  web: &base\n    image: nginx\n"],
    ["a merge key", "services:\n  web:\n    <<: {image: nginx}\n"],
  ])("refuses a resolved Compose file that still has %s", async (_what, yaml) => {
    const readConfig = async (content: string) => {
      await session.writeFile(`${mock.home}/canonical.yaml`, content);
      return session.script(dockerComposeConfigScript({
        composeFile: "compose.yaml", canonical: `${mock.home}/out.yaml`, json: `${mock.home}/out.json`, project: "egg-game",
      }));
    };
    const refused = await readConfig(yaml);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain("YAML tags, anchors or merge keys");
    expect((await readConfig("services:\n  web:\n    image: nginx\n")).code).toBe(0);
  });

  it("replaces a candidate container that an interrupted switch left behind", async () => {
    await session.script(`mkdir -p "$HOME/.containers" && touch "$HOME/.containers/egg-game-next"`);

    expect((await activate()).code).toBe(0);
  });

  it("marks the release current, so a scheduled job can be installed", async () => {
    expect((await activate()).code).toBe(0);

    const link = await session.exec(`readlink '${currentLink(mock.home, "game")}'`);
    expect(link.stdout.trim()).toBe(releaseDir(mock.home, "game", RELEASE));
    const job = await session.script(installJob({
      home: mock.home,
      slug: "game",
      jobId: RELEASE,
      unitDir: `${mock.home}/units`,
      serviceFile: "[Service]\n",
      timerFile: "[Timer]\n",
      enabled: false,
    }));
    expect(job.stderr).toBe("");
    expect(job.code).toBe(0);
  });
});

describe("deploying a container project", { timeout: 120_000 }, () => {
  let ctx: Awaited<ReturnType<typeof useFreshDb>>;
  let n = 0;

  beforeAll(async () => {
    ctx = await useFreshDb();
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  /** A queued production deployment of a container project, a Dockerfile one unless `extra` says otherwise. */
  async function queued(extra: Record<string, unknown> = {}) {
    n++;
    const userId = (await upsertUser({ id: `u${n}`, name: "Sam", email: null, slackId: null })).id;
    const server = await createServer(userId, `sam-c${n}`);
    const project = await createProject(userId, {
      serverId: server.id,
      name: "Game",
      repoUrl: "https://github.com/example/game",
      runtime: "node",
      deploymentMode: "dockerfile",
      dockerfilePath: "Dockerfile",
      containerPort: 8080,
      port: 3300 + n,
      ...extra,
    });
    const queue = () => enqueueDeployment(project, { env: "production", source: "manual", branch: "main", triggeredBy: userId });
    return { project, queue };
  }

  /** Run it against a container on which every command succeeds unless `fails` says otherwise. */
  async function deploy(
    deploymentId: string,
    fails: (script: string) => boolean = () => false,
    unitFile = "",
    job = runDeployJob,
    stored: (path: string) => string | null = () => RESOLVED_COMPOSE,
  ) {
    const scripts: string[] = [];
    const composeReads: string[] = [];
    const files: Record<string, string> = {};
    const session = {
      exec: async (command: string) => {
        const compose = command.endsWith(".compose.json'");
        const form = compose ? stored(command) : null;
        if (compose && command.startsWith("cat ")) composeReads.push(command);
        if (compose) return { code: form === null ? 1 : 0, stdout: command.startsWith("cat ") ? form ?? "" : "", stderr: "" };
        return { code: 0, stdout: command.startsWith("cat ") ? unitFile : "", stderr: "" };
      },
      script: async (script: string) => {
        scripts.push(script);
        // Every script gets the two lines the look for conflicts needs to read as complete and empty.
        return { code: fails(script) ? 1 : 0, stdout: "home=/root\nEND=1\n", stderr: "" };
      },
      uploadFile: async () => {},
      writeFile: async (path: string, content: string) => { files[path] = content; },
      close: () => {},
    } as unknown as NestSession;
    await job(deploymentId, {
      connect: async () => session,
      preflight: () => async () => containerReadyFacts,
      sourceBuild: async () => ({
        archivePath: "unused",
        sha256: "0".repeat(64),
        sizeBytes: 1,
        commit: { sha: "a".repeat(40), message: "test", author: "tester" },
        spec: resolveRuntime(
          { runtime: "node", installCommand: null, buildCommand: null, startCommand: "node x", outputDir: null },
          { lockfile: null, hasPackageJson: false, hasBuildScript: false, hasRequirements: false, hasPyproject: false, hasGemfile: false, hasComposer: false, hasCargoLock: false, hasMaven: false, hasGradle: false, nodeEngine: null },
        ),
        files: { lockfile: null, hasPackageJson: false, hasBuildScript: false, hasRequirements: false, hasPyproject: false, hasGemfile: false, hasComposer: false, hasCargoLock: false, hasMaven: false, hasGradle: false, nodeEngine: null },
        workDir: "",
      }),
      unitDir: "/etc/systemd/system",
      healthTimeoutSeconds: 1,
    } as PipelineDeps);
    const row = (await ctx.db.select().from(schema.deployments).where(eq(schema.deployments.id, deploymentId)).get())!;
    return { scripts, row, composeReads, files };
  }

  const compose = { deploymentMode: "compose", composeService: "web", composeFilePath: "compose.yaml", dockerfilePath: undefined };
  const isSwitch = (s: string) => s.includes("'docker' 'create'");
  const isHealthCheck = (s: string) => s.includes("deadline=$((SECONDS");

  it("switches the current link with the container", async () => {
    const { queue } = await queued();

    const { scripts, row } = await deploy((await queue()).id);

    expect(row.error).toBeNull();
    expect(row.state).toBe("ready");
    expect(scripts.find(isSwitch)).toContain(`/releases/${row.releaseId}' `);
  });

  it("reverts to a native release with its own service file, not a container", async () => {
    const { queue } = await queued();
    const live = await queue();
    await ctx.db.update(schema.deployments).set({ state: "ready", isCurrent: true }).where(eq(schema.deployments.id, live.id));
    let checks = 0;

    const { scripts, row } = await deploy(
      (await queue()).id,
      (s) => isHealthCheck(s) && checks++ === 0,
      "[Service]\nExecStart=/bin/bash -lc \"exec node server.js\"\n",
    );

    expect(row.state).toBe("error");
    const revert = scripts.find((s) => s.includes(`Switched to release ${live.releaseId.slice(0, 8)}`));
    expect(revert).toContain("exec node server.js");
    // The new container goes first: one that outlives its service would keep the port.
    expect(revert).toContain("docker rm -f -- 'egg-game-");
    expect(scripts.filter(isSwitch)).toHaveLength(1);
  });

  it("restores a native release with its own service file when a rollback fails", async () => {
    const { project, queue } = await queued();
    const live = await queue();
    await ctx.db.update(schema.deployments).set({ state: "ready", isCurrent: true }).where(eq(schema.deployments.id, live.id));
    const older = await enqueueDeployment(
      project,
      { env: "production", source: "rollback", branch: "main", port: project.port },
      "rollback"
    );
    let checks = 0;

    const { scripts } = await deploy(
      older.id,
      (s) => isHealthCheck(s) && checks++ === 0,
      "[Service]\nExecStart=/bin/bash -lc \"exec node server.js\"\n",
      runRollbackJob,
    );

    const restore = scripts.find((s) => s.includes(`Switched to release ${live.releaseId.slice(0, 8)}`));
    expect(restore).toContain("docker rm -f -- 'egg-game-");
    expect(scripts.filter(isSwitch)).toHaveLength(1);
  });

  const CONTAINER_UNIT = "[Service]\nExecStart=/bin/bash -lc \"exec docker start -a egg-game\"\n";

  /** A resolved Compose form whose main service keeps its data in `volume`. */
  const withVolume = (volume: string) => JSON.stringify({
    services: { web: { image: "nginx:1.27", volumes: [`${volume}:/data`] }, db: { image: "postgres:17" } },
    volumes: { [volume]: {} },
  });

  /** A live Compose release on its own port, and the forms stored for it and for every later release. */
  async function liveCompose() {
    const { project, queue } = await queued(compose);
    const live = await queue();
    await ctx.db.update(schema.deployments).set({ state: "ready", isCurrent: true, port: 4100 + n }).where(eq(schema.deployments.id, live.id));
    await ctx.db.update(schema.projects).set({ hasVolumes: true }).where(eq(schema.projects.id, project.id));
    const stored = (path: string) => withVolume(path.includes(live.releaseId) ? "olddata" : "newdata");
    return { project, queue, live, stored, port: 4100 + n };
  }

  const failFirstHealthCheck = () => {
    let checks = 0;
    return (s: string) => isHealthCheck(s) && checks++ === 0;
  };

  it("reverts a failed Compose release with the previous release's own services, volumes and port", async () => {
    const { queue, live, stored, port } = await liveCompose();

    const { scripts, row } = await deploy((await queue()).id, failFirstHealthCheck(), CONTAINER_UNIT, runDeployJob, stored);

    expect(row.state).toBe("error");
    const [, revert] = scripts.filter(isSwitch);
    expect(revert).toContain("_olddata:/data");
    expect(revert).not.toContain("_newdata");
    expect(revert).toContain(`'-p' '127.0.0.1:${port}:8080'`);
    expect(scripts.filter(isHealthCheck)[1]).toContain(`port=${port}\n`);
    const ups = scripts.filter((s) => s.includes("up -d --remove-orphans"));
    expect(ups).toHaveLength(2);
    expect(ups[1]).toContain(`${live.releaseId}.compose.yaml`);
  });

  it("does not revert onto the failed release's volumes when the previous form cannot be read", async () => {
    const { queue, live } = await liveCompose();
    const stored = (path: string) => (path.includes(live.releaseId) ? "not json" : withVolume("newdata"));

    const { scripts, row } = await deploy((await queue()).id, failFirstHealthCheck(), CONTAINER_UNIT, runDeployJob, stored);

    expect(row.state).toBe("error");
    expect(scripts.filter(isSwitch)).toHaveLength(1);
  });

  it("reverts a release from before the switch to Compose as the plain container it was", async () => {
    const { queue, live } = await liveCompose();
    const stored = (path: string) => (path.includes(live.releaseId) ? null : withVolume("newdata"));

    const { scripts } = await deploy((await queue()).id, failFirstHealthCheck(), CONTAINER_UNIT, runDeployJob, stored);

    const [, revert] = scripts.filter(isSwitch);
    expect(revert).toContain(live.releaseId.slice(0, 8));
    expect(revert).not.toContain("_newdata");
    expect(revert).not.toContain("'--network'");
  });

  it("records the switch only once it reaches it", async () => {
    const stopped = await liveCompose();
    const before = await deploy((await stopped.queue()).id, (s) => s.includes("up -d --remove-orphans"), CONTAINER_UNIT, runDeployJob, stopped.stored);
    expect(before.row.activationStartedAt).not.toBeNull();
    expect(before.row.switchStartedAt).toBeNull();

    const { queue } = await queued();
    const switched = await deploy((await queue()).id);
    expect(switched.row.switchStartedAt).not.toBeNull();
  });

  it("reverts with the port the previous release was run with, after the port is changed", async () => {
    const { project, queue, live } = await liveCompose();
    const recorded = JSON.stringify({ containerPort: 4321, servicePorts: null });
    await ctx.db.update(schema.deployments).set({ composeService: "web", releasePorts: recorded }).where(eq(schema.deployments.id, live.id));
    await ctx.db.update(schema.projects).set({ containerPort: 5678 }).where(eq(schema.projects.id, project.id));

    const { scripts, row } = await deploy((await queue()).id, failFirstHealthCheck(), CONTAINER_UNIT, runDeployJob, () => withVolume("data"));

    expect(row.releasePorts).toBe(JSON.stringify({ containerPort: 5678, servicePorts: null }));
    const [next, revert] = scripts.filter(isSwitch);
    expect(next).toContain(":5678'");
    expect(revert).toContain(":4321'");
  });

  it("reverts with the service name the previous release was built with, after the service is renamed", async () => {
    const { project, queue, live } = await liveCompose();
    await ctx.db.update(schema.deployments).set({ composeService: "web" }).where(eq(schema.deployments.id, live.id));
    await ctx.db.update(schema.projects).set({ composeService: "app" }).where(eq(schema.projects.id, project.id));
    const renamed = withVolume("newdata").replace('"web"', '"app"');
    const stored = (path: string) => (path.includes(live.releaseId) ? withVolume("olddata") : renamed);

    const { scripts, row } = await deploy((await queue()).id, failFirstHealthCheck(), CONTAINER_UNIT, runDeployJob, stored);

    expect(row.composeService).toBe("app");
    const [, revert] = scripts.filter(isSwitch);
    expect(revert).toContain("_olddata:/data");
  });

  /** Roll back to an older release while `live` serves. */
  async function rollbackFrom(fails: (script: string) => boolean, forms?: (live: string) => (path: string) => string | null) {
    const { project, live, stored, port } = await liveCompose();
    const older = await enqueueDeployment(
      project,
      { env: "production", source: "rollback", branch: "main", port: project.port },
      "rollback"
    );
    const result = await deploy(older.id, fails, CONTAINER_UNIT, runRollbackJob, forms?.(live.releaseId) ?? stored);
    return { ...result, live, port };
  }

  it("says the live release was restored only after it answers again", async () => {
    const { scripts, row, port } = await rollbackFrom(failFirstHealthCheck());

    expect(row.error).toContain("the release that was live before was restored");
    const [, restore] = scripts.filter(isSwitch);
    expect(restore).toContain("_olddata:/data");
    expect(restore).toContain(`'-p' '127.0.0.1:${port}:8080'`);
    expect(scripts.filter(isHealthCheck)[1]).toContain(`port=${port}\n`);
  });

  it("says so when a failed rollback cannot restore the live release either", async () => {
    let switches = 0;
    const failedRestore = await rollbackFrom((s) => isHealthCheck(s) || (isSwitch(s) && ++switches === 2));
    expect(failedRestore.row.error).toContain("could not be restored");
    expect(failedRestore.row.error).not.toContain("nothing was changed");

    const unhealthy = await rollbackFrom(isHealthCheck);
    expect(unhealthy.row.error).toContain("could not be restored");
  });

  it("never restores a release without its volumes when its stored form cannot be read", async () => {
    const { scripts, row } = await rollbackFrom(
      failFirstHealthCheck(),
      (live) => (path) => (path.includes(live) ? "not json" : withVolume("newdata")),
    );

    expect(row.error).toContain("could not be restored");
    expect(scripts.filter(isSwitch)).toHaveLength(1);
  });

  it("reads a Compose release's stored form once when rolling back", async () => {
    const { project } = await queued(compose);
    const older = await enqueueDeployment(
      project,
      { env: "production", source: "rollback", branch: "main", port: project.port },
      "rollback"
    );

    const { scripts, row, composeReads } = await deploy(older.id, undefined, "", runRollbackJob);

    expect(row.error).toBeNull();
    expect(scripts.some((s) => s.includes("up -d --remove-orphans 'app'"))).toBe(true);
    expect(scripts.find(isSwitch)).toContain("'--network'");
    expect(composeReads).toHaveLength(1);
  });

  it("reads the resolved Compose form of a prebuilt image once", async () => {
    const { queue } = await queued({ ...compose, composeFilePath: undefined, composeService: undefined, prebuiltImage: "nginx:1.27" });

    const { row, composeReads } = await deploy((await queue()).id);

    expect(row.error).toBeNull();
    expect(composeReads).toHaveLength(1);
  });

  /** A queued production deployment of an image app ("Run a container image"), optionally private. */
  async function queuedImage(extra: Record<string, unknown> = {}, login?: { host: string; username: string; password: string }) {
    n++;
    const userId = (await upsertUser({ id: `u${n}`, name: "Sam", email: null, slackId: null })).id;
    const server = await createServer(userId, `sam-c${n}`);
    const credential = login ? await createRegistryCredential(userId, login) : null;
    const project = await createProject(userId, {
      serverId: server.id,
      name: "Game",
      deploymentMode: "image",
      imageRef: "ghcr.io/acme/game:1.2.0",
      containerPort: 80,
      port: 3300 + n,
      ...(credential ? { registryCredentialId: credential.id } : {}),
      ...extra,
    });
    return { project, queue: () => enqueueDeployment(project, { env: "production", source: "manual", branch: "main", triggeredBy: userId }) };
  }

  it("deploys an image app through the generated Compose file, pulling with its registry login", async () => {
    const { queue } = await queuedImage({}, { host: "ghcr.io", username: "bot", password: "s3cret-token" });

    const { scripts, row, composeReads } = await deploy((await queue()).id);

    expect(row.error).toBeNull();
    expect(row.state).toBe("ready");
    expect(row.commitMessage).toBe("Using prebuilt image ghcr.io/acme/game:1.2.0");
    expect(composeReads).toHaveLength(1);
    // The login reaches Docker only as a mode-600 config for this release, keyed by the image's own host.
    const auth = scripts.find((s) => s.includes(".egg-registry-auth"));
    expect(auth).toContain(`"ghcr.io":{"auth":"${Buffer.from("bot:s3cret-token").toString("base64")}"}`);
    expect(scripts.some((s) => /DOCKER_CONFIG=.* pull/.test(s))).toBe(true);
    expect(scripts.find(isSwitch)).toContain("'--network'");
  });

  it("hands an image app its linked database's URL, and joins the database's network before the switch", async () => {
    const { project, queue } = await queuedImage({ imageRef: "nginx:1.27" });
    const id = `db${n}`;
    const password = "linked-database-password-0123";
    await ctx.db.insert(schema.databases).values({
      id, userId: project.userId, serverId: project.serverId, projectId: project.id, name: "game-db", engine: "postgres", version: "17",
      passwordEnc: seal(password, `database:${id}`), hostPort: 15432, envName: "DATABASE_URL", state: "running", createdAt: new Date(), updatedAt: new Date(),
    });
    const stack = `eggdb-game-db-${serverDiscriminator(project.serverId)}`;

    const { scripts, row, files } = await deploy((await queue()).id);

    expect(row.state).toBe("ready");
    const envFile = Object.entries(files).find(([path]) => path.includes(row.releaseId) && path.endsWith(".env"))?.[1] ?? "";
    expect(envFile).toContain(`postgres://egg:${password}@${stack}:5432/app`);
    const sw = scripts.find(isSwitch) ?? "";
    expect(sw).toContain(`docker network connect '${stack}_default'`);
    // Joined while the old container still runs, so a failure keeps it.
    expect(sw.indexOf("docker network connect")).toBeLessThan(sw.search(/docker rename '[^']+' '[^']+\.previous'/));
    // The password never reaches the deploy log.
    expect(JSON.stringify(await ctx.db.select().from(schema.deploymentLogs).where(eq(schema.deploymentLogs.deploymentId, row.id)))).not.toContain(password);
  });

  it("never pulls an image app set to use the cached image", async () => {
    const { queue } = await queuedImage({ imageRef: "nginx:1.27", pullPolicy: "cached" });

    const { scripts, row } = await deploy((await queue()).id);

    expect(row.state).toBe("ready");
    expect(scripts.some((s) => s.includes("compose") && / pull\b/.test(s))).toBe(false);
  });

  it("goes back to the old container's service after a switch to native", async () => {
    const { project, queue } = await queued();
    const live = await queue();
    await ctx.db.update(schema.deployments).set({ state: "ready", isCurrent: true }).where(eq(schema.deployments.id, live.id));
    await ctx.db.update(schema.projects).set({ deploymentMode: "native", containerPort: null, startCommand: "node x" }).where(eq(schema.projects.id, project.id));
    let checks = 0;

    const { scripts } = await deploy(
      (await queue()).id,
      (s) => isHealthCheck(s) && checks++ === 0,
      "[Service]\nExecStart=/bin/bash -lc \"exec docker start -a egg-game\"\n",
    );

    // The old container is stopped, or one that ignores its service stopping would keep answering on the port.
    const [activation, revert] = scripts.filter((s) => s.includes("Switched to release"));
    expect(activation).toMatch(/docker stop -- 'egg-game-[\s\S]*systemctl restart/);
    expect(revert).toContain("exec docker start -a egg-game");
    expect(revert).not.toContain("docker rm");
    expect(scripts.filter(isSwitch)).toHaveLength(0);
  });

  it("stops the live container when rolling back to a native release", async () => {
    const { project } = await queued({ deploymentMode: "native", containerPort: null, dockerfilePath: undefined });
    const older = await enqueueDeployment(
      project,
      { env: "production", source: "rollback", branch: "main", port: project.port },
      "rollback"
    );

    const { scripts } = await deploy(
      older.id,
      undefined,
      "[Service]\nExecStart=/bin/bash -lc \"exec docker start -a egg-game\"\n",
      runRollbackJob,
    );

    expect(scripts.find((s) => s.includes("Switched to release"))).toMatch(/docker stop -- 'egg-game-[\s\S]*systemctl restart/);
  });

  it("does not clean up a failed build a second time", async () => {
    const { queue } = await queued();

    const { scripts, row } = await deploy((await queue()).id, (s) => s.includes("systemd-run"));

    expect(row.state).toBe("error");
    expect(scripts.filter((s) => s.includes("The build scope "))).toHaveLength(1);
  });
});
