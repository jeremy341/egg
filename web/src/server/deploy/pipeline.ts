import { lstatSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { open } from "@/server/crypto";
import { planPullAuth } from "@/server/build-pull-secrets";
import { receiveUploadedArchive } from "@/server/builds/archives";
import { receiveGithubRelease } from "@/server/builds/release";
import { GithubBuildError, discardUpload } from "@/server/builds/uploads";
import { config, githubConfigured } from "@/server/config";
import { resolveEnvReferences } from "@/server/env-refs";
import { resolveProjectReferences } from "@/server/project-references";
import { installationToken } from "@/server/github/app";
import { scanProjectImage } from "@/server/image-scans";
import { getDb, schema } from "@/server/db";
import { APP_STOPPED_MESSAGE, isAppStopped, STOP_TIMEOUT_MS } from "@/server/deploy/app-state";
import { defaultSourceBuilder, resolveInside, type Builder } from "@/server/deploy/build";
import { scoreFileProblemsInCheckout } from "@/server/deploy/score-file";
import { BuildLockError } from "@/server/deploy/build-lock";
import { reportCommitStatus } from "@/server/deploy/commit-status";
import { RELEASE_COMMAND_TIMEOUT_SECONDS } from "@/lib/release-command";
import { dockerReleaseCommandScript, nativeReleaseCommandScript, releaseCommandFailure, renderReleaseEnv } from "@/server/deploy/release-command";
import { ContainerBuildError, checkContainerReady, composeConfigFiles, discardBuildScript, dockerfileBuildStep, releaseEnvFile, runContainerBuild } from "@/server/deploy/container-build";
import { composeMainImage, composeMainVolumes, validateResolvedCompose } from "@/server/deploy/docker-target";
import { preflightNeeds, sessionPreflight, type PreflightRunner } from "@/server/deploy/container-probe";
import {
  DEFAULT_UNIT_DIR,
  KEEP_PREVIEWS,
  KEEP_RELEASES,
  SH_MARKER_HELPERS,
  currentEnvLink,
  currentLink,
  envFileOf,
  releaseDir,
  serverDiscriminator,
  unitName,
} from "@/server/deploy/layout";
import { blockingConflicts, probeConflicts, repoNameOf } from "@/server/adoption";
import { npmCachePlan } from "@/server/deploy/download-cache";
import { deploymentRecorder, measureStage } from "@/server/deploy/performance";
import { DeploymentLogger } from "@/server/deploy/logger";
import * as remote from "@/server/deploy/remote";
import {
  ENV_KEY,
  RESERVED_ENV,
  StartCommandError,
  parseEnvFile,
  renderEnvFile,
  resolveStartCommand,
} from "@/server/deploy/runtime";
import { servicePortsForProject } from "@/server/service-config";
import { commentDeploymentOnPr } from "@/server/github/pulls";
import { notifyDeploymentFinished } from "@/server/notify";
import { dispatchDeploymentEvent } from "@/server/webhooks";
import { connectToServer, type ServerRow } from "@/server/servers";
import { shellQuote, type NestSession } from "@/server/ssh/connection";
import { probeSession, type NestProbe } from "@/server/ssh/probe";
import { buildCpuRange, reportedCpus, reportedMemoryMb } from "@/lib/build-memory";
import { providerClientForUser, publicProviderClient } from "@/server/providers/connections";
import { buildProviderSource } from "@/server/providers/source";
import { registryAuthKey, registryCredentialsForDeploy, registryDockerConfigJson } from "@/server/registry-credentials";
import { buildSecretEnv, buildSecretsForDeploy, receivesBuildSecrets } from "@/server/build-secrets";
import { registryLoginFor } from "@/server/registry";
import { linkedDatabaseEnv } from "@/server/databases";
import { resourceLimitsFor } from "@/server/project-limits";
import {
  buildPrebuiltComposeArtifact,
  deploysThroughCompose,
  PREBUILT_COMPOSE_FILE_PATH,
  PREBUILT_COMPOSE_SERVICE,
  registryImageOf,
} from "@/server/deploy/prebuilt-compose";

export class DeployError extends Error {}

export type PipelineDeps = {
  /** Clone and pack the source only; the install and build run on the container. Defaults to the real one. */
  sourceBuild?: Builder;
  /** The check run on the container before anything is uploaded. Defaults to the real script. */
  preflight?: (session: NestSession) => PreflightRunner;
  /** How often a build waits to look at the container's build lock again, in ms. */
  lockPollMs?: number;
  /** GitHub builds: how long a deployment waits for the release to arrive, and how often it looks. Defaults: 60 minutes, 10 seconds. */
  githubWait?: { timeoutMs?: number; pollMs?: number };
  /** Archive deployments: how long a deployment waits for its upload, and how often it looks. Defaults: 2 minutes, 1 second. */
  archiveWait?: { timeoutMs?: number; pollMs?: number };
  connect: (server: ServerRow) => Promise<NestSession>;
  /** Short-lived GitHub token for a private repo, if the App is set up. */
  installationToken?: (installationId: number) => Promise<string>;
  unitDir: string;
  /** Replaces the project's own wait for a new release to answer. For tests. */
  healthTimeoutSeconds?: number;
};

export function defaultDeps(): PipelineDeps {
  return {
    sourceBuild: defaultSourceBuilder,
    connect: (server) => connectToServer(server, { allowDuringCleanup: true }),
    installationToken: githubConfigured() ? (id) => installationToken(id) : undefined,
    unitDir: config().UNIT_DIR || DEFAULT_UNIT_DIR,
  };
}

type Project = typeof schema.projects.$inferSelect;
type Deployment = typeof schema.deployments.$inferSelect;

async function load(deploymentId: string) {
  const db = await getDb();
  const dep = await db
    .select()
    .from(schema.deployments)
    .where(eq(schema.deployments.id, deploymentId))
    .get();
  if (!dep) throw new DeployError("Deployment not found");
  const project = await db
    .select()
    .from(schema.projects)
    .where(eq(schema.projects.id, dep.projectId))
    .get();
  if (!project) throw new DeployError("Project not found");
  const server = await db
    .select()
    .from(schema.servers)
    .where(eq(schema.servers.id, project.serverId))
    .get();
  if (!server) throw new DeployError("Server not found");
  return { db, dep, project, server };
}

/** Remove the generated main-service policy before validating or retaining resolved Compose JSON. */
function withoutMainComposeRestart(input: unknown, serviceName: string): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const compose = input as { services?: Record<string, unknown> };
  const service = compose.services?.[serviceName];
  if (typeof service !== "object" || service === null || Array.isArray(service)) return input;
  const mainService = { ...(service as Record<string, unknown>) };
  delete mainService.restart;
  return { ...compose, services: { ...compose.services, [serviceName]: mainService } };
}

/** Decrypted variables for one environment, minus names we reserve. */
export function mergeEnvForDeployment(
  rows: Array<{ key: string; target: "all" | "production" | "preview"; value: string }>,
  env: "production" | "preview"
): Record<string, string> {
  const out: Record<string, string> = {};
  const specificity = new Map<string, number>();
  for (const row of rows) {
    if (!ENV_KEY.test(row.key) || RESERVED_ENV.has(row.key.toUpperCase())) continue;
    if (row.target !== "all" && row.target !== env) continue;
    const rank = row.target === env ? 1 : 0;
    if ((specificity.get(row.key) ?? -1) > rank) continue;
    out[row.key] = row.value;
    specificity.set(row.key, rank);
  }
  return out;
}

export async function envForDeployment(
  projectId: string,
  env: "production" | "preview"
): Promise<Record<string, string>> {
  const db = await getDb();
  const [project, rows] = await Promise.all([
    db.select({ userId: schema.projects.userId })
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId))
      .get(),
    db
    .select()
    .from(schema.envVars)
    .where(eq(schema.envVars.projectId, projectId)),
  ]);
  const defaultSet = project
    ? await db.select({ id: schema.sharedEnvSets.id })
      .from(schema.sharedEnvSets)
      .where(and(
        eq(schema.sharedEnvSets.userId, project.userId),
        eq(schema.sharedEnvSets.isDefault, true),
      ))
      .get()
    : undefined;
  const sharedRows = defaultSet
    ? await db.select().from(schema.sharedEnvVars).where(eq(schema.sharedEnvVars.setId, defaultSet.id))
    : [];
  // One undecryptable row (e.g. after an APP_SECRET rotation or a restore) must not
  // break every env read and every deployment. Skip that key with a clear warning;
  // the remaining variables still work and the operator can repair the bad row.
  const decrypted = rows.flatMap((r) => {
    try {
      return [{ ...r, value: open(r.valueEnc, `env:${projectId}:${r.key}:${r.target}`) }];
    } catch (err) {
      console.warn(
        `Skipping env var ${r.key} for project ${projectId}: it cannot be decrypted with the current APP_SECRET.`,
        err instanceof Error ? err.message : err
      );
      return [];
    }
  });
  const decryptedShared = sharedRows.flatMap((r) => {
    try {
      return [{ ...r, value: open(r.valueEnc, `shared-env:${r.setId}:${r.key}:${r.target}`) }];
    } catch (err) {
      console.warn(
        `Skipping shared env var ${r.key} in environment ${r.setId}: it cannot be decrypted with the current APP_SECRET.`,
        err instanceof Error ? err.message : err
      );
      return [];
    }
  });
  // Resolve target-specific values within each source first, then layer project
  // values over shared values. Reserved variables are filtered in both layers,
  // leaving Egg's generated runtime values authoritative.
  const merged = {
    ...mergeEnvForDeployment(decryptedShared, env),
    ...mergeEnvForDeployment(decrypted, env),
  };
  return resolveEnvReferences(merged);
}

/** Open Docker build arguments only for this build; skip undecryptable values so Docker can use its defaults. */
async function buildArgsForDeployment(project: Project): Promise<Record<string, string>> {
  if (project.deploymentMode !== "dockerfile" || !project.buildArgs) return {};
  let args: unknown;
  try {
    args = JSON.parse(project.buildArgs);
  } catch {
    return {};
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return {};
  const out: Record<string, string> = {};
  for (const [key, valueEnc] of Object.entries(args as Record<string, unknown>)) {
    if (typeof valueEnc !== "string" || !ENV_KEY.test(key)) continue;
    try {
      out[key] = open(valueEnc, `build-arg:${project.id}:${key}`);
    } catch (err) {
      console.warn(
        `Skipping build argument ${key} for project ${project.id}: it cannot be decrypted with the current APP_SECRET.`,
        err instanceof Error ? err.message : err
      );
    }
  }
  return out;
}

/** Match Dockerfile base images to stored credentials; unreadable or escaping files receive no credentials. */
function dockerfilePullAuthText(workDir: string, rootDir: string, dockerfilePath: string | null): string {
  // An upload-sourced build has no local clone to read from.
  if (!workDir) return "";
  try {
    const file = resolveInside(path.join(workDir, "src", rootDir), dockerfilePath || "Dockerfile");
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return "";
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/**
 * The app container's memory ceiling: the host's default tightened by the
 * project's saved limit. When neither side sets one, pass no flag at all.
 */
function appMemoryMb(hostMb: number | undefined, projectMb: number | null): number | undefined {
  const ceiling = Math.min(hostMb ?? Number.POSITIVE_INFINITY, projectMb ?? Number.POSITIVE_INFINITY);
  return Number.isFinite(ceiling) ? ceiling : undefined;
}

/** Preserve cancellation across worker state updates. Once live, a release finishes as ready so it
 * remains available for rollback even if cancellation arrived late. */
async function setState(
  id: string,
  state: Deployment["state"],
  extra: Partial<typeof schema.deployments.$inferInsert> = {},
  released = false,
  /** CAS guard: move only from these states, used so a late failure never flips a live deployment to error. */
  onlyWhen?: Deployment["state"][]
): Promise<boolean> {
  const db = await getDb();
  const where =
    state === "canceled" || released
      ? eq(schema.deployments.id, id)
      : and(
          eq(schema.deployments.id, id),
          onlyWhen ? inArray(schema.deployments.state, onlyWhen) : ne(schema.deployments.state, "canceled")
        );
  const moved = await db
    .update(schema.deployments)
    .set({ state, ...extra, ...(state === "canceled" ? {
      // Keep durable PR-close cleanup intent when a canceled worker exits.
      error: sql`coalesce(${schema.deployments.error}, ${extra.error ?? null})`,
    } : {}) })
    .where(where)
    .returning({ id: schema.deployments.id });
  if (moved.length === 0) return false;
  void dispatchDeploymentEvent(id, { state }); // outbound webhooks; never throws
  if (state === "ready" || state === "error") {
    // Fire and forget: notifyDeploymentFinished never throws.
    void notifyDeploymentFinished(id);
    void commentDeploymentOnPr(id);
  }
  if (state === "building") void reportCommitStatusForDeployment(id, "pending");
  else if (state === "ready") void reportCommitStatusForDeployment(id, "success");
  else if (state === "error") void reportCommitStatusForDeployment(id, "failure");
  return true;
}

/** Report deployment state to supported source providers. Status failures are logged and never change
 * the deployment outcome. */
async function reportCommitStatusForDeployment(id: string, state: "pending" | "success" | "failure"): Promise<void> {
  try {
    const db = await getDb();
    const dep = await db.select().from(schema.deployments).where(eq(schema.deployments.id, id)).get();
    if (!dep || !dep.commitSha) return;
    const project = await db.select().from(schema.projects).where(eq(schema.projects.id, dep.projectId)).get();
    if (!project || project.sourceProvider === "github" || project.sourceProvider === "generic") return;
    await reportCommitStatus(
      {
        sourceProvider: project.sourceProvider,
        providerConnectionId: project.providerConnectionId,
        userId: project.userId,
        repoFullName: project.repoFullName,
        repoUrl: project.repoUrl,
      },
      dep.commitSha,
      state,
      `${config().APP_URL}/projects/${project.slug}/deployments/${id}`
    );
  } catch (err) {
    console.warn(`Could not report the ${state} commit status for deployment ${id}:`, err instanceof Error ? err.message : err);
  }
}

/** Scan live releases asynchronously; scanner failures are logged and never change deployment success. */
async function scanDeploymentImage(project: Project, deploymentId: string, imageRef: string): Promise<void> {
  try {
    await scanProjectImage({ project, deploymentId, imageRef });
  } catch (err) {
    console.warn(`The image scan of ${imageRef} for deployment ${deploymentId} failed:`, err instanceof Error ? err.message : err);
  }
}

async function stateOf(id: string) {
  const db = await getDb();
  return (
    await db.select({ s: schema.deployments.state }).from(schema.deployments).where(eq(schema.deployments.id, id)).get()
  )?.s;
}

/** Atomically win the activation boundary against a concurrent user cancel. */
async function beginActivation(id: string): Promise<boolean> {
  const db = await getDb();
  const moved = await db
    .update(schema.deployments)
    .set({ activationStartedAt: new Date() })
    .where(
      and(
        eq(schema.deployments.id, id),
        eq(schema.deployments.state, "deploying"),
        isNull(schema.deployments.activationStartedAt)
      )
    )
    .returning({ id: schema.deployments.id });
  return moved.length === 1;
}

/** Recorded just before the running app is touched, so recovery knows whether an interrupted job got that far. */
async function markSwitch(id: string): Promise<void> {
  const db = await getDb();
  await db.update(schema.deployments).set({ switchStartedAt: new Date() }).where(eq(schema.deployments.id, id));
}

/** Run a remote script and stream output into the deployment log. */
async function runRemoteScript(
  session: NestSession,
  log: DeploymentLogger,
  label: string,
  script: string,
  timeoutMs = 120_000,
  signal?: AbortSignal
) {
  const result = await session.script(script, {
    timeoutMs,
    signal,
    outputTailBytes: 65536,
    onLine: (l, stream) => (stream === "stderr" ? log.warn(l) : log.info(l)),
  });
  if (result.code === remote.NOT_OURS_EXIT) {
    // Something on the container is not ours. The script says what, in plain words.
    throw new DeployError(
      result.stderr.trim().slice(0, 300) || `${label} stopped: it would overwrite something Egg did not create.`
    );
  }
  if (result.code !== 0) {
    throw new DeployError(`${label} failed (exit ${result.code}).`);
  }
  return result;
}

/** Run a project's release command, streaming its output to the deploy log. Any failure stops the deploy before the switch. */
async function runReleaseCommand(session: NestSession, log: DeploymentLogger, script: string, signal: AbortSignal) {
  const result = await session.script(script, {
    // The command's own timeout fires first; this is only the backstop for a lost connection.
    timeoutMs: (RELEASE_COMMAND_TIMEOUT_SECONDS + 60) * 1000,
    signal,
    outputTailBytes: 65536,
    onLine: (l, stream) => (stream === "stderr" ? log.warn(l) : log.info(l)),
  });
  if (result.code !== 0) throw new DeployError(releaseCommandFailure(result.code));
}

async function getProbe(session: NestSession, server: ServerRow): Promise<NestProbe> {
  const probe = await probeSession(session);
  const db = await getDb();
  await db
    .update(schema.servers)
    .set({ probe: JSON.stringify(probe), lastCheckedAt: new Date() })
    .where(eq(schema.servers.id, server.id));
  return probe;
}

/** The project as the release was run: its own container and service ports, not the ones saved since. */
function withReleasePorts(project: Project, dep: Deployment): Project {
  if (dep.releasePorts === null) return project; // Built before the ports were recorded.
  const { containerPort, servicePorts } = JSON.parse(dep.releasePorts) as Pick<Project, "containerPort" | "servicePorts">;
  return { ...project, containerPort, servicePorts };
}

/** The ports a release's container publishes. A preview publishes only the first, on its own host port. */
function portMappingsFor(project: Project, dep: Deployment) {
  if (project.servicePorts === null && project.containerPort === null) return [];
  return servicePortsForProject(project)
    .filter((_, index) => dep.env !== "preview" || index === 0)
    .map((port, index) => ({
      hostPort: index === 0 ? dep.port : port.servicePort,
      containerPort: port.containerPort,
      protocol: port.protocol,
    }))
    .filter((port) => port.hostPort > 0);
}

/** What the service file of a container release runs. */
const CONTAINER_UNIT = "exec docker start -a ";

/** Going back re-creates a container, unless the project has only just left native mode and the live service was native. */
function revertsToContainer(projectUsesDocker: boolean, previousUnitFile: string | null) {
  return projectUsesDocker && (previousUnitFile === null || previousUnitFile.includes(CONTAINER_UNIT));
}

/** A container can outlive the `docker start -a` its service ran, and would keep the port from the native one. */
function removeContainer(container: string) {
  return `docker rm -f -- ${shellQuote(container)} ${shellQuote(remote.setAsideName(container))} >/dev/null 2>&1 || true\n`;
}

/** Runtime ceilings of a production or preview container: the host's, tightened by the project's saved limits. */
function containerLimits(probe: NestProbe, server: ServerRow, project: { cpuCores: number | null; memoryLimitMb: number | null }) {
  return {
    memoryMb: appMemoryMb(probe.memTotalMb ?? undefined, project.memoryLimitMb),
    cpus: Math.min(
      Math.max(0.5, Number(probe.cpus ?? reportedCpus(server.probe) ?? 1) - 0.5),
      project.cpuCores ?? Number.POSITIVE_INFINITY
    ),
    pidsLimit: 512,
  };
}

/** The main Compose service a release built now would use. */
function composeServiceOf(project: Project): string {
  return registryImageOf(project) ? project.composeService || PREBUILT_COMPOSE_SERVICE : project.composeService ?? "";
}

/** A release's stored resolved Compose form: its aux services, and its container's network and volumes. */
async function storedCompose(
  session: NestSession,
  project: Project,
  home: string,
  composeProject: string,
  releaseId: string,
  service: string,
  signal?: AbortSignal
): Promise<{ aux: string[]; extras: { network?: string; volumes?: string[] } }> {
  const read = await session.exec(`cat ${shellQuote(composeConfigFiles(home, project.slug, releaseId).json)}`, { signal });
  if (read.code !== 0) throw new DeployError("The Compose form of that release is no longer on your server. Deploy the branch again instead.");
  try {
    const json: unknown = JSON.parse(read.stdout);
    const parsed = validateResolvedCompose(json, { service, containerPort: project.containerPort ?? null, project: composeProject });
    if (parsed.errors.length === 0) {
      return {
        aux: parsed.aux,
        extras: { network: `${composeProject}_default`, volumes: composeMainVolumes(json, service, composeProject) },
      };
    }
  } catch {
    /* reported below */
  }
  throw new DeployError("The Compose form of that release could not be read. Deploy the branch again instead.");
}

/**
 * Put the container of the release that was live before back as it ran then: its own Compose
 * services, network, volumes and port, never those of the release that just failed.
 */
async function restoreContainerRelease(a: {
  session: NestSession;
  log: DeploymentLogger;
  label: string;
  project: Project;
  previous: Deployment;
  home: string;
  scope: string;
  unit: string;
  candidateSuffix: string;
  networks: string[];
  limits: ReturnType<typeof containerLimits>;
}) {
  const { session, log, previous, home, scope } = a;
  const project = withReleasePorts(a.project, previous);
  const composeProject = remote.dockerComposeProjectName(project.slug, scope);
  const files = composeConfigFiles(home, project.slug, previous.releaseId);
  // The release says what it was built as; the project's settings may have changed since. A release from before
  // that was recorded counts as Compose only if its stored form is still there.
  const service = previous.composeService
    ?? ((await session.exec(`test -e ${shellQuote(files.json)}`)).code === 0 ? composeServiceOf(project) : "");
  const stored = service
    ? await storedCompose(session, project, home, composeProject, previous.releaseId, service)
    : { aux: [], extras: {} };
  if (stored.aux.length > 0) {
    await runRemoteScript(
      session, log, "Starting the Compose services",
      remote.dockerComposeUpScript({ composeFile: files.canonical, project: composeProject, services: stored.aux }),
      300_000
    );
  }
  const container = remote.dockerContainerName(project.slug, undefined, scope);
  const env = await readReleaseEnv(session, home, project.slug, previous.releaseId);
  await runRemoteScript(session, log, a.label, remote.dockerActivationScript({
    unit: a.unit,
    container,
    candidate: `${container}${a.candidateSuffix}`,
    // The previous release's image and variables file are kept with its folder.
    release: { home, slug: project.slug, releaseId: previous.releaseId },
    networks: a.networks,
    create: remote.dockerCreateCommand({
      container,
      image: remote.dockerImageTag(project.slug, previous.releaseId, false, scope),
      env,
      hostPort: previous.port === 0 ? null : previous.port,
      containerPort: project.containerPort ?? null,
      portMappings: portMappingsFor(project, previous),
      ...a.limits,
      ...stored.extras,
    }),
  }));
}

/** The variables a release was deployed with, from its file on the server (not the project's current ones). */
async function readReleaseEnv(session: NestSession, home: string, slug: string, releaseId: string, signal?: AbortSignal) {
  // A release made before the files moved to env/ still has its own .env.
  const file = shellQuote(envFileOf(home, slug, releaseId));
  const legacy = shellQuote(`${releaseDir(home, slug, releaseId)}/.env`);
  const read = await session.exec(`if [ -f ${file} ]; then cat ${file}; else cat ${legacy}; fi`, { signal });
  if (read.code !== 0) throw new DeployError(`The variables file of release ${releaseId.slice(0, 8)} could not be read.`);
  return parseEnvFile(read.stdout);
}

function unitPaths(project: Project, dep: Deployment, home: string, scope: string) {
  const preview = dep.env === "preview" ? { releaseId: dep.releaseId } : undefined;
  const unit = unitName(project.slug, preview, scope);
  const workDir = preview
    ? releaseDir(home, project.slug, dep.releaseId)
    : currentLink(home, project.slug);
  // The variables file is never inside the release folder (a static app serves that folder).
  // A preview reads its own file; production reads the current.env link, which follows `current`.
  const envFile = preview ? envFileOf(home, project.slug, dep.releaseId) : currentEnvLink(home, project.slug);
  return { unit, workDir, envFile };
}

async function healthy(
  session: NestSession,
  log: DeploymentLogger,
  unit: string,
  port: number | null,
  project: Project,
  timeoutSeconds: number
): Promise<boolean> {
  const intervalSeconds = project.healthDeployIntervalSeconds;
  const requestTimeoutSeconds = project.healthTimeoutSeconds;
  const res = await session.script(
    port === null
      ? remote.workerHealthCheck(unit)
      : remote.healthCheck({ unit, port, path: project.healthPath, timeoutSeconds, intervalSeconds, requestTimeoutSeconds }),
    {
      // The last try may begin just before the wait ends.
      timeoutMs: (timeoutSeconds + intervalSeconds + requestTimeoutSeconds + 15) * 1000,
      onLine: (l) => log.info(l),
    }
  );
  return res.code === 0;
}

async function logJournal(session: NestSession, log: DeploymentLogger, unit: string) {
  log.warn(`Last log lines from ${unit}:`);
  await session
    .script(remote.journalTail(unit, 30), { timeoutMs: 20_000, onLine: (l) => log.warn(l) })
    .catch(() => {});
}

/** The production deployment currently serving traffic, if any. */
async function currentProduction(projectId: string, excludeId?: string) {
  const db = await getDb();
  const rows = await db
    .select()
    .from(schema.deployments)
    .where(
      and(
        eq(schema.deployments.projectId, projectId),
        eq(schema.deployments.env, "production"),
        eq(schema.deployments.isCurrent, true)
      )
    );
  return rows.find((r) => r.id !== excludeId) ?? null;
}

async function markCurrent(projectId: string, deploymentId: string) {
  const db = await getDb();
  // One statement, so a failure cannot leave the project with no current release at all.
  await db
    .update(schema.deployments)
    .set({ isCurrent: sql`${schema.deployments.id} = ${deploymentId}` })
    .where(
      and(eq(schema.deployments.projectId, projectId), eq(schema.deployments.env, "production"))
    );
}

/**
 * A production deployment starts the service, which the owner may have stopped after this one was queued.
 * Called before the build and again before the switch. The deployment fails and the service is not touched.
 */
async function assertOwnerHasNotStopped(projectId: string) {
  if (await isAppStopped(projectId)) throw new DeployError(APP_STOPPED_MESSAGE);
}

/** Stopped while this deployment was activating, and the activation started the service anyway. Stop it again. */
async function keepStopped(session: NestSession, log: DeploymentLogger, project: Project, unit: string, scope: string) {
  const db = await getDb();
  const now = await db
    .select({ stoppedAt: schema.projects.stoppedAt })
    .from(schema.projects)
    .where(eq(schema.projects.id, project.id))
    .get();
  if (!now?.stoppedAt) return;
  const container = project.deploymentMode === "native" ? undefined : remote.dockerContainerName(project.slug, undefined, scope);
  const stopped = await session
    .script(remote.stopUnit(unit, container), { timeoutMs: STOP_TIMEOUT_MS })
    .then((r) => r.code === 0)
    .catch(() => false);
  if (stopped) log.info("The app was stopped before this deployment, so it is stopped again.");
  else log.warn("The app was stopped before this deployment, but it could not be stopped again. Stop it from the project's settings.");
}

/** Remove old releases and previews, on the server and in the records. */
async function cleanup(
  session: NestSession,
  log: DeploymentLogger,
  project: Project,
  home: string,
  unitDir: string,
  currentReleaseId: string | null,
  scope: string
) {
  const db = await getDb();
  const all = await db
    .select()
    .from(schema.deployments)
    .where(
      and(
        eq(schema.deployments.projectId, project.id),
        eq(schema.deployments.state, "ready"),
        eq(schema.deployments.cleanedUp, false)
      )
    )
    .orderBy(desc(schema.deployments.createdAt));

  // Previews: keep the newest few, stop the rest.
  const previews = all.filter((d) => d.env === "preview");
  const previewsWithFailedCleanup = new Set<string>();
  for (const old of previews.slice(KEEP_PREVIEWS)) {
    log.info(`Removing old preview ${old.releaseId.slice(0, 8)}`);
    const removed = await session
      .script(
        remote.removePreview({
          home,
          slug: project.slug,
          releaseId: old.releaseId,
          unit: unitName(project.slug, { releaseId: old.releaseId }, scope),
          unitDir,
          docker: project.deploymentMode !== "native",
          scope,
        }),
        { timeoutMs: 60_000 }
      )
      .then((result) => result.code === 0)
      .catch(() => false);
    if (removed) {
      await db.update(schema.deployments).set({ cleanedUp: true }).where(eq(schema.deployments.id, old.id));
    } else {
      previewsWithFailedCleanup.add(old.releaseId);
    }
  }
  const keptPreviewReleases = previews.slice(0, KEEP_PREVIEWS).map((d) => d.releaseId);

  // Production: keep the newest few distinct releases plus the current one.
  const keep = new Set<string>([...keptPreviewReleases, ...previewsWithFailedCleanup]);
  if (currentReleaseId) keep.add(currentReleaseId);
  const seen = new Set<string>();
  for (const d of all.filter((x) => x.env === "production")) {
    if (seen.size >= KEEP_RELEASES) break;
    seen.add(d.releaseId);
  }
  for (const r of seen) keep.add(r);

  // A build of this project that is running right now keeps its variables file. (A project has one
  // deploy at a time, so this is normally empty; the file of an interrupted build is removed.)
  const building = (
    await db
      .select({ releaseId: schema.deployments.releaseId })
      .from(schema.deployments)
      .where(and(eq(schema.deployments.projectId, project.id), inArray(schema.deployments.state, ["building", "deploying"])))
  ).map((d) => d.releaseId);

  const pruned = await session
    .script(remote.pruneReleases(home, project.slug, [...keep], building, unitDir, project.deploymentMode !== "native", scope), {
      timeoutMs: 120_000,
      onLine: (l) => log.info(l),
    })
    .then((result) => result.stdout ?? "")
    .catch(() => "");
  // Only releases the prune script confirmed removing are marked cleaned up, so
  // a failed prune (a blip, a stopped script mid-way) keeps them as rollback
  // targets that the server still has on disk.
  const removedIds = new Set(
    pruned
      .split("\n")
      .map((l) => /^Removed old release ([0-9a-f]{8})/.exec(l.trim())?.[1])
      .filter((id): id is string => Boolean(id))
  );
  for (const d of all.filter((x) => x.env === "production" && !keep.has(x.releaseId))) {
    if (removedIds.has(d.releaseId.slice(0, 8))) {
      await db.update(schema.deployments).set({ cleanedUp: true }).where(eq(schema.deployments.id, d.id));
    }
  }
}

function throwIfCanceled(signal: AbortSignal) {
  if (signal.aborted) throw new DeployError("The deployment was canceled.");
}

/** Pull logins for a Compose release: the project's own credentials, plus the registry login an image app pulls with. */
async function pullCredentialsFor(project: Project) {
  const own = await registryCredentialsForDeploy(project.id);
  if (project.deploymentMode !== "image" || !project.registryCredentialId) return own;
  let login: Awaited<ReturnType<typeof registryLoginFor>>;
  try {
    login = await registryLoginFor(project.userId, project.registryCredentialId);
  } catch {
    throw new DeployError("The registry login this app pulls with is gone or cannot be read. Choose another login in the app's settings.");
  }
  const key = registryAuthKey(login.host);
  return [...own.filter((c) => registryAuthKey(c.registry) !== key), { registry: login.host, username: login.username, secret: login.password }];
}

/** Build the project and release it. */
export async function runDeployJob(
  deploymentId: string,
  deps: PipelineDeps = defaultDeps(),
  signal: AbortSignal = new AbortController().signal
): Promise<void> {
  const { db, dep, project, server } = await load(deploymentId);
  // Same-slug projects on other accounts of this host must never share a unit,
  // container, image or Compose volume. Every host-global name carries this scope.
  const scope = serverDiscriminator(server.id);
  const log = new DeploymentLogger(deploymentId);
  const recordStage = deploymentRecorder(deploymentId);
  let workDir: string | null = null;
  let session: NestSession | null = null;
  let previewUnitWritten = false;
  // Set once the build has handed over the release folder, so a failure before the switch can remove it.
  let releaseBuilt = false;
  let remoteHome: string | null = null;
  let productionUnitWritten = false;
  let productionActivated = false;
  let activationBegun = false;
  let productionUnitName: string | null = null;
  let previousUnitFile: string | null = null;
  let nextProductionUnitFile: string | null = null;
  // A GitHub build: the release is uploaded by the project's workflow, and nothing is cloned or built here.
  // An image app, or a Compose project with a prebuilt image: nothing is built, a generated Compose file runs the image.
  const prebuiltImage = registryImageOf(project);
  const composeFilePath = prebuiltImage ? project.composeFilePath || PREBUILT_COMPOSE_FILE_PATH : project.composeFilePath ?? "";
  const composeService = composeServiceOf(project);
  const githubBuild = !prebuiltImage && project.buildLocation === "github";
  let ownsUpload = false;

  try {
    if ((await stateOf(deploymentId)) !== "queued") return;
    // The mode at deploy time: docker builds its image on the target, inside the same capped scope as a native build.
    const dockerMode = project.deploymentMode !== "native";
    if (dockerMode && githubBuild) throw new DeployError("Container projects build their image on your server. GitHub build settings are for native projects.");
    if (dockerMode && deploysThroughCompose(project) && dep.env === "preview") throw new DeployError("PR previews are not available for Compose projects or image apps yet. Deploy to production instead.");
    if (project.deploymentMode === "image" && !prebuiltImage) throw new DeployError("This image app has no image set. Choose one in the app's settings.");
    if (dep.triggeredBy && dep.triggeredBy !== project.userId) {
      throw new DeployError("The deployment actor no longer has permission to deploy this project.");
    }
    if (!(await setState(deploymentId, "building", { startedAt: new Date() }))) return;
    ownsUpload = githubBuild || dep.source === "archive";
    if (dep.env === "production") await assertOwnerHasNotStopped(project.id);
    log.info(
      `Deploying ${project.name} (${dep.env}) to ${server.nestUsername}@${server.host}`
    );

    const env = await envForDeployment(project.id, dep.env);
    // A linked one-click database hands production its connection variable, and a container app its network.
    // Previews never get it: a pull request must not reach production data.
    const linked = dep.env === "production" ? await linkedDatabaseEnv(project) : { env: {}, networks: [], notes: [] };
    for (const note of linked.notes) log.info(note);
    Object.assign(env, linked.env);
    // A `${project:<id>}` reference becomes another app's address on this server. Checked again on every deploy.
    const references = await resolveProjectReferences(project, env, dep.env);
    for (const note of references.notes) log.info(note);
    if (references.problems.length > 0) throw new DeployError(references.problems.join(" "));
    Object.assign(env, references.env);
    if (dockerMode) {
      try {
        remote.dockerEnv(env);
      } catch (err) {
        throw new DeployError((err as Error).message);
      }
    }
    const token =
      !githubBuild && !prebuiltImage && project.installationId && deps.installationToken
        ? await deps.installationToken(project.installationId)
        : null;
    // Build arguments ride the build environment only: they never reach the
    // app's runtime env file, and their values are masked in the log like
    // every other secret.
    const buildArgs = project.deploymentMode === "dockerfile" ? await buildArgsForDeployment(project) : {};
    // Build secrets go to production builds only, as BuildKit `--secret`s: a preview build, which may come
    // from an untrusted pull request, never receives them. Like build args they stay out of the runtime env.
    const buildSecrets = receivesBuildSecrets(project.deploymentMode, dep.env)
      ? await buildSecretsForDeploy(project.id)
      : [];
    const buildSecretValues = buildSecretEnv(buildSecrets);
    const buildEnv = { ...env, ...buildArgs, ...buildSecretValues };
    log.setSecrets([...Object.values(env), ...Object.values(buildArgs), ...Object.values(buildSecretValues), token ?? ""]);

    // ---- source (on this machine). Egg only clones and packs the source here; the install and build
    // run later on the Nest container, under a memory and CPU cap. No project is built on Egg's machine.
    const built = await measureStage("source", async () => prebuiltImage
      ? await buildPrebuiltComposeArtifact({
          deploymentId,
          image: prebuiltImage,
          composeFilePath,
          composeService,
          containerPort: project.containerPort,
          pullPolicy: project.pullPolicy,
          log: log.log,
        })
      : githubBuild
      ? await receiveGithubRelease({
          deploymentId,
          commit: dep.commitSha,
          branch: dep.branch,
          runtime: {
            runtime: project.runtime,
            installCommand: project.installCommand,
            buildCommand: project.buildCommand,
            startCommand: project.startCommand,
            outputDir: project.outputDir,
          },
          log,
          signal,
          // Anything but "building" (canceled, or the deployment removed) ends the wait.
          isCanceled: async () => (await stateOf(deploymentId)) !== "building",
          wait: deps.githubWait,
        })
      : dep.source === "archive"
      ? await receiveUploadedArchive({
          deploymentId,
          runtime: {
            runtime: project.runtime,
            installCommand: project.installCommand,
            buildCommand: project.buildCommand,
            startCommand: project.startCommand,
            outputDir: project.outputDir,
          },
          log,
          signal,
          // Anything but "building" (canceled, or the deployment removed) ends the wait.
          isCanceled: async () => (await stateOf(deploymentId)) !== "building",
          wait: deps.archiveWait,
        })
      : await (async () => {
      const request = {
        deploymentId,
        enableDownloadCache: project.buildCacheEnabled,
        runtime: {
          runtime: project.runtime,
          installCommand: project.installCommand,
          buildCommand: project.buildCommand,
          startCommand: project.startCommand,
          outputDir: project.outputDir,
        },
        rootDir: project.rootDir,
        source: {
          cloneUrl: project.repoUrl,
          token,
          branch: dep.branch,
          sha: dep.source === "redeploy" ? dep.commitSha : null,
          privateSubmodules: project.privateSubmodules,
        },
        env,
        log: log.log,
        signal,
      };
      if (project.sourceProvider === "github") return (deps.sourceBuild ?? defaultSourceBuilder)(request);
      if (project.sourceProvider === "generic") {
        // Push-webhook deployments carry the commit to build; the clone is
        // anonymous, so pinning that sha is what makes the deploy the pushed one.
        const sha = dep.source === "redeploy" || dep.source === "webhook" ? dep.commitSha : null;
        return (deps.sourceBuild ?? defaultSourceBuilder)({ ...request, source: { ...request.source, token: null, provider: "generic", sha } });
      }
      if (!project.repoFullName) throw new DeployError("This source provider is not configured for deployment.");
      if (dep.source === "webhook" && !dep.commitSha) throw new DeployError("A webhook deployment requires a commit.");
      const api = project.providerConnectionId ? await providerClientForUser(project.userId, project.providerConnectionId, project.sourceProvider) : publicProviderClient(project.sourceProvider, project.repoUrl);
      const repository = await api.getRepository(project.repoFullName);
      if (repository.cloneUrl.replace(/\.git$/, "") !== project.repoUrl.replace(/\/$/, "").replace(/\.git$/, "") || (!project.providerConnectionId && repository.private)) throw new DeployError("The provider repository no longer matches this project.");
      return buildProviderSource(request, api, project.repoFullName,
        { sha: dep.source === "webhook" || dep.source === "redeploy" ? dep.commitSha : null, requireBranchMatch: dep.source === "webhook" },
        path.resolve(config().DEPLOY_WORK_DIR, deploymentId));
      })(), recordStage);
    workDir = built.workDir || null;
    throwIfCanceled(signal);
    await db
      .update(schema.deployments)
      .set({
        commitSha: prebuiltImage ? null : built.commit.sha,
        commitMessage: prebuiltImage
          ? `Using prebuilt image ${prebuiltImage}`
          : githubBuild
          ? dep.commitMessage || `Built on GitHub Actions (run ${"run" in built ? built.run : ""})`
          : built.commit.message,
        author: prebuiltImage ? null : built.commit.author || dep.author,
        archiveBytes: built.sizeBytes,
      })
      .where(eq(schema.deployments.id, deploymentId));

    // A Score-created project: score.yaml at the deployed commit must still describe it, or the deploy stops before
    // anything reaches the server. Previews run the same check, so they never accept what production would refuse.
    if (project.scoreFile) {
      const problems = await scoreFileProblemsInCheckout(
        path.join(built.workDir, "src"),
        project.rootDir,
        { composeService: project.composeService, containerPort: project.containerPort, port: project.port, workloadKind: project.workloadKind },
        new Set(Object.keys(env)),
      );
      if (problems.length > 0) throw new DeployError(`score.yaml does not match this project. ${problems.join(" ")} Fix the file or the project settings, then deploy again.`);
    }

    // ---- release on Nest
    // The deployment stays "building" until the build has finished on the container.
    log.info("Connecting to your Nest container");
    // A Dockerfile build may pull its base images from private registries: log
    // in with the project's stored registry credentials for the length of the
    // build, and log out after. Compose pulls read their own DOCKER_CONFIG
    // auth dir instead, so they need no login here.
    const pullAuth =
      project.deploymentMode === "dockerfile"
        ? await planPullAuth(project, dockerfilePullAuthText(built.workDir, project.rootDir, project.dockerfilePath))
        : undefined;
    session = await deps.connect(server);
    throwIfCanceled(signal);
    const probe = await getProbe(session, server);
    const home = probe.home;
    remoteHome = home;
    const unitInfo = unitPaths(project, dep, home, scope);
    productionUnitName = unitInfo.unit;
    // Saved project ceilings apply to production deploys only; previews keep the server's.
    const projectLimits = dep.env === "production"
      ? await resourceLimitsFor(project.id)
      : { cpuCores: null, memoryLimitMb: null };

    // ---- Docker release naming, for both modes. The unit runs `docker start -a <container>`
    // so systemd keeps its restart, journal, and active checks for the container too.
    const previewRelease = dep.env === "preview" ? { releaseId: dep.releaseId } : undefined;
    const dockerContainer = remote.dockerContainerName(project.slug, previewRelease, scope);
    const dockerImage = remote.dockerImageTag(project.slug, dep.releaseId, dep.env === "preview", scope);
    const composeProject = remote.dockerComposeProjectName(project.slug, scope);
    const composePaths = composeConfigFiles(home, project.slug, dep.releaseId);
    const composeMode = deploysThroughCompose(project);
    const deploymentPortMappings = portMappingsFor(project, dep);
    // Registry credentials for the prebuilt Compose images. With none stored the
    // pull runs unauthenticated, exactly as it did before they existed.
    const registryAuth = composeMode ? await pullCredentialsFor(project) : [];
    const registryAuthDir = `${releaseDir(home, project.slug, dep.releaseId)}/.egg-registry-auth`;
    // The registry config embeds the pull secrets; mask them like every other
    // secret in case anything ever echoes the prepare script or pull output.
    if (registryAuth.length > 0) {
      log.setSecrets([...Object.values(env), ...Object.values(buildArgs), ...Object.values(buildSecretValues), token ?? "", registryDockerConfigJson(registryAuth)]);
    }
    // The aux services of the resolved Compose form, and the main service's named volumes, are
    // read from the resolved output after the unpack; they steer activation below.
    let composeAux: string[] = [];
    let composeVolumes: string[] = [];
    let resolvedCompose: unknown;

    /** The `docker create` call for one release. Preview releases use the preview image tag. */
    const dockerCreateFor = (releaseId: string) =>
      remote.dockerCreateCommand({
        container: dockerContainer,
        image: remote.dockerImageTag(project.slug, releaseId, dep.env === "preview", scope),
        env,
        hostPort: dep.port === 0 ? null : dep.port,
        containerPort: project.containerPort ?? null,
        portMappings: deploymentPortMappings,
        ...(composeMode ? { network: `${composeProject}_default`, volumes: composeVolumes } : {}),
        ...containerLimits(probe, server, projectLimits),
      });

    let startCommand: string;
    if (dockerMode) {
      // The image carries its own runtime; the start command presets play no part.
      startCommand = "";
    } else {
      try {
        startCommand = resolveStartCommand(project, probe, dep.port);
      } catch (e) {
        if (e instanceof StartCommandError) throw new DeployError(e.message);
        throw e;
      }
    }

    // Look before touching anything: a service, folder or port that is not ours,
    // or the same repo already running by hand, stops the deploy here.
    const firstProduction = dep.env === "production" && !(await currentProduction(project.id, dep.id));
    const conflicts = blockingConflicts(
      await probeConflicts(session, {
        unitDir: deps.unitDir,
        slug: project.slug,
        unit: unitInfo.unit,
        port: dep.port,
        repo: project.repoFullName ?? repoNameOf(project.repoUrl),
      }),
      firstProduction
    );
    if (conflicts.length > 0) {
      for (const c of conflicts) log.warn(c.detail);
      throw new DeployError(
        `Nothing was changed on your container. ${conflicts
          .slice(0, 3)
          .map((c) => c.detail)
          .join(" ")}`
      );
    }

    throwIfCanceled(signal);
    // A GitHub release is already built, so the user's own install command plays no part in what the container needs.
    // A Docker build needs nothing from the runtime's own tools, but it runs under the same cap as a native one.
    const needs = dockerMode
      ? { node: false, nodeEngine: null, packageManager: null, python: false, buildWork: true }
      : preflightNeeds(githubBuild ? { runtime: project.runtime, installCommand: null } : project, built.files, built.spec);
    if (dockerMode) {
      const dockerThere = await session.exec("command -v docker >/dev/null 2>&1");
      if (dockerThere.code !== 0) throw new DeployError("Docker is not available on this container, so this project cannot deploy in a container mode. Switch it to native.");
      // A build secret needs BuildKit; refuse here, before anything is uploaded or created on the container.
      if (buildSecrets.length > 0) {
        const buildx = await session.exec("docker buildx version >/dev/null 2>&1");
        if (buildx.code !== 0) {
          throw new DeployError("This project has build secrets, but Docker on this container cannot build with them: it needs the buildx plugin (Docker 23 or newer, or the docker-buildx-plugin package). Install it, or remove the build secrets, then deploy again. Nothing was changed on your container.");
        }
      }
    }
    const preflight = deps.preflight ? deps.preflight(session) : sessionPreflight(session);
    // Look at the container before anything is uploaded or created: one fix line, nothing changed.
    await checkContainerReady({ preflight, needs, home, slug: project.slug, log, signal });
    await runRemoteScript(session, log, "Preparing folders", remote.prepareDirs(home, project.slug, scope), 120_000, signal);
    await runRemoteScript(session, log, "Checking the service name", remote.guardUnitFree(deps.unitDir, unitInfo.unit, project.slug, scope), 120_000, signal);

    // Install and build in the new release folder, under a cap, while the running app keeps serving.
    // Docker modes build the image (or prepare the Compose stack) in the same scope and watchdog.
    // A build that fails or is canceled removes its own folder.
    await runContainerBuild({
      session,
      log,
      serverId: server.id,
      deploymentId,
      home,
      slug: project.slug,
      releaseId: dep.releaseId,
      built,
      env: buildEnv,
      memoryMb: server.buildMemoryMb,
      cpuCores: Math.min(server.buildCpuQuarters / 4, buildCpuRange(probe.cpus ?? reportedCpus(server.probe)).max),
      containerMemoryMb: probe.memTotalMb ?? reportedMemoryMb(server.probe),
      appRunning: Boolean(await currentProduction(project.id, dep.id)),
      needs,
      preflight,
      signal,
      lockPollMs: deps.lockPollMs,
      artifact: githubBuild ? "the release built on GitHub" : undefined,
      pullAuth,
      recordStage,
      ...(dockerMode && project.deploymentMode === "dockerfile"
        ? {
            dockerSteps: [
              dockerfileBuildStep({
                image: dockerImage,
                dockerfilePath: project.dockerfilePath ?? "",
                targetStage: project.dockerTargetStage,
                // An empty value is not exported by the build env file, so it
                // must not set the flag either: the Dockerfile default stands.
                buildArgNames: Object.keys(buildArgs).filter((k) => buildArgs[k] !== ""),
                buildSecretNames: buildSecrets.map((s) => s.name),
              }),
            ],
          }
        : {}),
      ...(dockerMode && composeMode
        ? {
            dockerPrepare: {
              label: "Reading the Compose file",
              script:
                remote.dockerComposeConfigScript({
                  composeFile: `${releaseDir(home, project.slug, dep.releaseId)}/${composeFilePath}`,
                  canonical: composePaths.canonical,
                  json: composePaths.json,
                  project: composeProject,
                }) +
                // With credentials stored, a private Docker config is written for this
                // release before the pull; the pull reads it through DOCKER_CONFIG and
                // the last step removes it. No credentials, no extra script.
                (registryAuth.length > 0
                  ? remote.dockerAuthConfigScript({
                      dir: registryAuthDir,
                      configJson: registryDockerConfigJson(registryAuth),
                    })
                  : ""),
              jsonPath: composePaths.json,
              steps: (json: unknown) => {
                resolvedCompose = json;
                const validationInput = prebuiltImage
                  ? withoutMainComposeRestart(json, composeService)
                  : json;
                const parsed = validateResolvedCompose(validationInput, {
                  service: composeService,
                  containerPort: project.containerPort ?? null,
                  project: composeProject,
                });
                if (parsed.errors.length > 0) {
                  throw new ContainerBuildError(`The Compose file is not one Egg can deploy: ${parsed.errors.slice(0, 3).join(" ")}`);
                }
                composeAux = parsed.aux;
                composeVolumes = composeMainVolumes(json, composeService, composeProject);
                const mainImage = composeMainImage(json, composeService);
                if (!mainImage) {
                  throw new ContainerBuildError(`The main Compose service ${composeService} has no image Docker could resolve.`);
                }
                return [
                  // An image app set to "Use cached" never pulls: the image must already be on the server.
                  ...(project.deploymentMode === "image" && project.pullPolicy === "cached"
                    ? []
                    : [{
                        label: "Pulling the Compose images",
                        command: `${registryAuth.length > 0 ? `DOCKER_CONFIG=${shellQuote(registryAuthDir)} ` : ""}docker compose -f ${shellQuote(composePaths.canonical)} -p ${shellQuote(composeProject)} pull`,
                      }]),
                  // Compose only pulls; no image with Egg's release tag exists. Tag the
                  // validated image inside the same capped scope so create, prune and
                  // rollback keep using the same release-tag contract as Dockerfile mode.
                  {
                    label: "Tagging the main image",
                    command: `docker tag ${shellQuote(mainImage)} ${shellQuote(dockerImage)}`,
                  },
                  // The credentials were only for the pull; drop them once the images are
                  // local. A build that fails here discards the whole release folder, so
                  // the config cannot survive the deploy either way.
                  ...(registryAuth.length > 0
                    ? [{ label: "Removing the registry credentials", command: `rm -rf ${shellQuote(registryAuthDir)}` }]
                    : []),
                ];
              },
            },
          }
        : {}),
      cache: dockerMode ? null : npmCachePlan({ enabled: project.buildCacheEnabled, env: dep.env, lockHash: "npmLockHash" in built ? built.npmLockHash ?? null : null, buildInstall: built.spec.buildInstall, remoteInstall: built.spec.remoteInstall }),
      npmLockHash: "npmLockHash" in built ? built.npmLockHash ?? null : null,
    });
    // From here a failure, or a cancel, would leave the folder behind, so the catch block removes it.
    releaseBuilt = true;
    if (prebuiltImage) {
      const safeCompose = withoutMainComposeRestart(resolvedCompose, composeService);
      await session.writeFile(composePaths.json, `${JSON.stringify(safeCompose)}\n`, "644", { signal });
    }
    throwIfCanceled(signal);
    await db.update(schema.deployments)
      .set({
        composeService: composeMode ? composeService : "",
        releasePorts: JSON.stringify({ containerPort: project.containerPort, servicePorts: project.servicePorts }),
      })
      .where(eq(schema.deployments.id, deploymentId));
    if (composeMode) {
      // A Compose main service with a named volume must be recreated, never run beside a second copy.
      // Record what this release mounts, and move the app to "recreate" when it does. Never a refusal:
      // an existing volume app keeps deploying, under the one strategy that is safe for it.
      const hasVolume = composeVolumes.length > 0;
      await db.update(schema.projects)
        .set({ hasVolumes: hasVolume, ...(hasVolume ? { deployStrategy: "recreate" as const } : {}) })
        .where(eq(schema.projects.id, project.id));
    }
    if (!(await setState(deploymentId, "deploying"))) {
      // Canceled while the build ran: nothing was switched, so remove the release folder it made.
      await session
        .script(discardBuildScript({ home, slug: project.slug, releaseId: dep.releaseId }), { timeoutMs: 60_000 })
        .catch(() => {});
      throw new DeployError("The deployment was canceled.");
    }

    await session.writeFile(envFileOf(home, project.slug, dep.releaseId), renderEnvFile(env), "600", { signal });

    const venv =
      !dockerMode && project.runtime === "python" && (built.files.hasRequirements || built.files.hasPyproject)
        ? `${unitInfo.workDir}/.venv/bin`
        : undefined;
    // ---- release command: after the build, before anything is switched. A failure here fails the deploy
    // while the current release keeps serving; the catch block removes this unbuilt-to-live release folder.
    if (project.releaseCommand && dep.env === "preview") {
      log.info("The release command does not run for pull request previews.");
    }
    if (project.releaseCommand && dep.env === "production") {
      log.info(`Running the release command: ${project.releaseCommand}`);
      const limits = containerLimits(probe, server, projectLimits);
      if (dockerMode) {
        await runReleaseCommand(session!, log, dockerReleaseCommandScript({
          container: `${dockerContainer}-release`,
          image: dockerImage,
          env,
          command: project.releaseCommand,
          volumes: composeVolumes,
          networks: [...(composeMode ? [`${composeProject}_default`] : []), ...linked.networks],
          ...limits,
        }), signal);
      } else {
        await session!.writeFile(releaseEnvFile(home, project.slug, dep.releaseId), renderReleaseEnv(env, dep.port || null), "600", { signal });
        await runReleaseCommand(session!, log, nativeReleaseCommandScript({
          home,
          slug: project.slug,
          releaseId: dep.releaseId,
          command: project.releaseCommand,
          pathPrefix: venv ? `${releaseDir(home, project.slug, dep.releaseId)}/.venv/bin` : undefined,
          memoryMb: limits.memoryMb,
          cpus: limits.cpus,
        }), signal);
      }
      throwIfCanceled(signal);
    }
    const unitFile = dockerMode
      ? remote.dockerUnitFile({
          slug: project.slug,
          description: `Egg: ${project.name}${dep.env === "preview" ? ` (preview ${dep.releaseId.slice(0, 8)})` : ""}`,
          container: dockerContainer,
          scope,
        })
      : remote.unitFile({
        slug: project.slug,
        description: `Egg: ${project.name}${dep.env === "preview" ? ` (preview ${dep.releaseId.slice(0, 8)})` : ""}`,
        workDir: unitInfo.workDir,
        envFile: unitInfo.envFile,
        port: dep.port || null,
        startCommand,
        pathPrefix: venv,
        scope,
        cpuCores: projectLimits.cpuCores ?? undefined,
        memoryLimitMb: projectLimits.memoryLimitMb ?? undefined,
      });
    if (dep.env === "production") {
      const currentUnit = await session.exec(`cat ${shellQuote(`${deps.unitDir}/${unitInfo.unit}`)}`);
      previousUnitFile = currentUnit.code === 0 ? currentUnit.stdout : null;
      nextProductionUnitFile = unitFile;
    }
    if (dep.env === "preview") {
      await session.writeFile(`${deps.unitDir}/${unitInfo.unit}`, unitFile, "644", { signal });
      previewUnitWritten = true;
      await runRemoteScript(session, log, "Registering the service", remote.installUnit(deps.unitDir, unitInfo.unit), 120_000, signal);
      throwIfCanceled(signal);
    }

    // ---- switch over, with automatic revert
    const previous = dep.env === "production" ? await currentProduction(project.id, dep.id) : null;
    // A revert starts the previous release again, and its log may print values the project no longer has.
    if (previous?.releaseId) {
      const stored = await readReleaseEnv(session, home, project.slug, previous.releaseId, signal).catch(() => ({}));
      log.setSecrets([
        ...Object.values(env), ...Object.values(buildArgs), ...Object.values(buildSecretValues), token ?? "",
        ...(registryAuth.length > 0 ? [registryDockerConfigJson(registryAuth)] : []),
        ...Object.values<string>(stored),
      ]);
    }
    throwIfCanceled(signal);
    if (dep.env === "production") await assertOwnerHasNotStopped(project.id);
    if (!(await beginActivation(deploymentId))) throw new DeployError("The deployment was canceled before activation.");
    activationBegun = true;

    await measureStage("activation", async () => {
    if (dep.env === "production") {
      await session!.writeFile(`${deps.unitDir}/${unitInfo.unit}`, unitFile, "644");
      productionUnitWritten = true;
      await runRemoteScript(session!, log, "Registering the service", remote.installUnit(deps.unitDir, unitInfo.unit));
      if (dockerMode) {
        if (composeMode && composeAux.length > 0) {
          await runRemoteScript(
            session!, log, "Starting the Compose services",
            remote.dockerComposeUpScript({ composeFile: composePaths.canonical, project: composeProject, services: composeAux }),
            300_000
          );
        }
        await markSwitch(deploymentId);
        await runRemoteScript(
          session!, log, "Switching the release",
          remote.dockerActivationScript({
            unit: unitInfo.unit,
            container: dockerContainer,
            candidate: `${dockerContainer}-next`,
            create: dockerCreateFor(dep.releaseId),
            release: { home, slug: project.slug, releaseId: dep.releaseId },
            networks: linked.networks,
          })
        );
      } else {
        await markSwitch(deploymentId);
        await runRemoteScript(
          session!, log, "Switching the release",
          remote.activateProduction({
            home,
            slug: project.slug,
            releaseId: dep.releaseId,
            unit: unitInfo.unit,
            unitDir: deps.unitDir,
            restoreUnitFile: previousUnitFile,
            stopContainer: previousUnitFile?.includes(CONTAINER_UNIT) ? dockerContainer : undefined,
          })
        );
      }
      productionActivated = true;
    } else if (dockerMode) {
      if (composeMode && composeAux.length > 0) {
        await runRemoteScript(
          session!, log, "Starting the Compose services",
          remote.dockerComposeUpScript({ composeFile: composePaths.canonical, project: composeProject, services: composeAux }),
          300_000
        );
      }
      await markSwitch(deploymentId);
      await runRemoteScript(
        session!, log, "Starting the preview",
        remote.dockerActivationScript({
          unit: unitInfo.unit,
          container: dockerContainer,
          candidate: `${dockerContainer}-next`,
          create: dockerCreateFor(dep.releaseId),
        })
      );
    } else {
      await markSwitch(deploymentId);
      await runRemoteScript(session!, log, "Starting the preview", remote.startUnit(unitInfo.unit));
    }
    }, recordStage);

    const waitSeconds = deps.healthTimeoutSeconds ?? project.healthDeployWaitSeconds;
    log.info(project.workloadKind === "worker" ? "Checking that the worker stays active" : `Waiting for the app to answer on port ${dep.port}`);
    const ok = await measureStage("health", () => healthy(
      session!,
      log,
      unitInfo.unit,
      project.workloadKind === "worker" ? null : dep.port,
      project,
      waitSeconds
    ), recordStage, null, Boolean).catch((err: unknown) => {
      // A dropped SSH link during the check is treated like an unhealthy app, so the revert below still runs.
      log.error(`The health check failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    });

    if (!ok) {
      await logJournal(session, log, unitInfo.unit);
      if (dep.env === "production" && previous) {
        log.warn("Reverting to the previous release");
        let back = false;
        try {
          if (revertsToContainer(dockerMode, previousUnitFile)) {
            await restoreContainerRelease({
              session, log, label: "Reverting", project, previous, home, scope,
              unit: unitInfo.unit,
              candidateSuffix: "-revert",
              networks: linked.networks,
              limits: containerLimits(probe, server, projectLimits),
            });
          } else {
            await runRemoteScript(
              session,
              log,
              "Reverting",
              (dockerMode ? removeContainer(dockerContainer) : "") + remote.activateProduction({
                home,
                slug: project.slug,
                releaseId: previous.releaseId,
                unit: unitInfo.unit,
                unitDir: deps.unitDir,
                unitFile: previousUnitFile,
                restoreUnitFile: nextProductionUnitFile,
              })
            );
          }
          back = await healthy(session, log, unitInfo.unit, project.workloadKind === "worker" ? null : previous.port, project, Math.max(20, waitSeconds));
        } catch (e) {
          log.error(e instanceof Error ? e.message : String(e));
        }
        log.info(
          !back
            ? "The previous release did not come back either. Check the logs."
            : previous.port !== dep.port && project.workloadKind !== "worker"
              ? `The previous release is running again on port ${previous.port}, not port ${dep.port}. A domain mapped to port ${dep.port} will not reach it until you map it back to port ${previous.port}.`
              : "The previous release is serving traffic again."
        );
      }
      throw new DeployError(
        project.workloadKind === "worker" ? "The worker did not stay active. Check its logs and start command." : `The new release did not become healthy on port ${dep.port}. Make sure your app listens on the PORT environment variable and on 0.0.0.0.`
      );
    }

    // ---- success
    if (dep.env === "production") await markCurrent(project.id, dep.id);
    log.info(
      project.workloadKind === "worker" ? "Worker is running." : dep.env === "production"
        ? `Live on port ${dep.port}. Map your domain to this port in the Nest dashboard.`
        : `Preview is running on port ${dep.port}. Map a domain to it in the Nest dashboard to open it.`
    );
    // Mark ready first so this release counts when old ones are cleaned up.
    // The release is already live, so a cancel that arrived after the switch cannot undo it.
    const finished = await setState(deploymentId, "ready", { finishedAt: new Date() }, dep.env === "production");
    if (!finished) throw new DeployError("The pull request closed while its preview was starting.");
    // The release is live: scan its image in the background. Preview images are
    // short-lived, so only production ones are scanned.
    if (dockerMode && dep.env === "production") void scanDeploymentImage(project, deploymentId, dockerImage);
    // A failure while tidying up must not reach the handler below, which would remove the preview that is now live.
    await cleanup(session, log, project, home, deps.unitDir, dep.env === "production" ? dep.releaseId : (previous?.releaseId ?? null), scope)
      .catch((err: unknown) => log.warn(`The release is live, but older ones could not be tidied up: ${err instanceof Error ? err.message : String(err)}`));
    await log.flush();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error(message);
    await log.flush().catch(() => {});
    const canceled = (await stateOf(deploymentId)) === "canceled";
    // A built release that was never switched on is a folder nothing serves, and its sealed env file would stay
    // behind with it: remove it, or it fills the disk and blocks every later deploy's space check. A live release
    // is never touched here, and neither is one whose activation had already begun.
    if (releaseBuilt && session && remoteHome && !activationBegun && !productionActivated && !previewUnitWritten) {
      await session
        .script(discardBuildScript({ home: remoteHome, slug: project.slug, releaseId: dep.releaseId }), { timeoutMs: 60_000 })
        .catch(() => {});
    }
    if (previewUnitWritten && session) {
      // A preview that did not come up must not stay behind as an enabled, restarting service.
      const home = remoteHome;
      if (home) {
        const removed = await session
          .script(
            remote.removePreview({
              home,
              slug: project.slug,
              releaseId: dep.releaseId,
              unit: unitName(project.slug, { releaseId: dep.releaseId }, scope),
              unitDir: deps.unitDir,
              docker: project.deploymentMode !== "native",
              scope,
            }),
            { timeoutMs: 60_000 }
          )
          .then((result) => result.code === 0)
          .catch(() => false);
        if (removed) {
          await db.update(schema.deployments).set({ cleanedUp: true }).where(eq(schema.deployments.id, deploymentId));
        } else {
          // The unit could not be removed whole; at least stop and disable it so a
          // preview that never came up does not restart-loop forever. Best effort.
          const unit = unitName(project.slug, { releaseId: dep.releaseId }, scope);
          const stopped = await session
            .script(SH_MARKER_HELPERS + remote.removeOwnUnit(deps.unitDir, unit, project.slug, scope), { timeoutMs: 60_000 })
            .then((result) => result.code === 0)
            .catch(() => false);
          if (!stopped) log.warn(`Could not remove or stop the preview service ${unit}; it may keep restarting on the server.`);
        }
      }
    }
    if (dep.env === "production" && productionUnitWritten && !productionActivated && session) {
      if (productionUnitName) {
        await session.script(remote.restoreUnit(deps.unitDir, productionUnitName, previousUnitFile), { timeoutMs: 30_000 }).catch(() => {});
      }
    }
    if (dep.env === "production" && activationBegun && session) {
      await keepStopped(session, log, project, unitName(project.slug, undefined, scope), scope);
    }
    const failure = { error: log.mask(message).slice(0, 500), finishedAt: new Date() };
    if (canceled) {
      await setState(deploymentId, "canceled", failure);
    } else {
      // Only a deployment still in flight can fail: a late error (for example
      // from cleanup) must not mark a release that is already live as error.
      await setState(deploymentId, "error", failure, false, ["queued", "building", "deploying"]);
    }
    if (!(err instanceof DeployError) && !(err instanceof ContainerBuildError) && !(err instanceof BuildLockError) && !(err instanceof GithubBuildError) && !canceled) {
      // Unexpected failures are still reported to the user, but also logged.
      // The raw error can carry sealed env values, so the log only sees the masked form.
      console.error(`Deployment ${deploymentId} failed`, log.mask(err instanceof Error ? err.message : String(err)));
    }
  } finally {
    session?.close();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
    if (ownsUpload) discardUpload(deploymentId);
    await log.flush().catch(() => {});
  }
}

/** Switch production back to an earlier release that is still on the server. */
export async function runRollbackJob(
  deploymentId: string,
  deps: PipelineDeps = defaultDeps(),
  signal: AbortSignal = new AbortController().signal
): Promise<void> {
  const { dep, project, server } = await load(deploymentId);
  const scope = serverDiscriminator(server.id);
  const composeProject = remote.dockerComposeProjectName(project.slug, scope);
  const log = new DeploymentLogger(deploymentId);
  let session: NestSession | null = null;
  let activationBegun = false;

  try {
    if ((await stateOf(deploymentId)) !== "queued") return;
    await assertOwnerHasNotStopped(project.id);
    const dockerMode = project.deploymentMode !== "native";
    // A failure below (docker, the app's journal lines, a restored unit) can echo the project's
    // environment values into the stored log and the raw console error: register them with the
    // logger, exactly like the deploy path does, so log.mask actually masks them.
    // A rollback re-creates a container from an older release; it joins the networks of the app's databases now.
    const linked = await linkedDatabaseEnv(project);
    const secrets = [...Object.values(await envForDeployment(project.id, dep.env)), ...Object.values(linked.env)];
    log.setSecrets(secrets);
    if (dep.triggeredBy && dep.triggeredBy !== project.userId) {
      throw new DeployError("The deployment actor no longer has permission to deploy this project.");
    }
    if (!(await setState(deploymentId, "deploying", { startedAt: new Date() }))) return;
    throwIfCanceled(signal);
    log.info(`Rolling ${project.name} back to release ${dep.releaseId.slice(0, 8)}`);

    session = await deps.connect(server);
    throwIfCanceled(signal);
    const probe = await getProbe(session, server);
    const home = probe.home;
    const unit = unitName(project.slug, undefined, scope);
    const previous = await currentProduction(project.id, dep.id);
    // Rollbacks are production deploys, so the project's saved ceilings apply too.
    const projectLimits = await resourceLimitsFor(project.id);

    throwIfCanceled(signal);
    const exists = await session.exec(
      `test -d ${shellQuote(releaseDir(home, project.slug, dep.releaseId))}`,
      { signal }
    );
    if (exists.code !== 0) {
      throw new DeployError(
        "That release is no longer on your server (old releases are removed to save disk space)."
      );
    }

    // Both releases that may run here keep their own variables, which can differ from the current
    // ones (a rotated or removed value). Mask those too, before anything echoes them.
    for (const releaseId of [dep.releaseId, previous?.releaseId]) {
      if (!releaseId) continue;
      const stored = await readReleaseEnv(session, home, project.slug, releaseId, signal).catch(() => ({}));
      secrets.push(...Object.values<string>(stored));
    }
    log.setSecrets(secrets);

    throwIfCanceled(signal);
    const oldUnit = await session.exec(`cat ${shellQuote(`${deps.unitDir}/${unit}`)}`);
    const previousUnitFile = oldUnit.code === 0 ? oldUnit.stdout : null;
    throwIfCanceled(signal);
    await assertOwnerHasNotStopped(project.id);
    if (!(await beginActivation(deploymentId))) throw new DeployError("The rollback was canceled before activation.");
    activationBegun = true;
    // A Compose release's aux services, network and named volumes come from its stored resolved form.
    const composeRelease = async (releaseId: string, built: string | null) => {
      const service = built ?? (deploysThroughCompose(project) ? composeServiceOf(project) : "");
      return service
        ? storedCompose(session!, withReleasePorts(project, dep), home, composeProject, releaseId, service, signal)
        : { aux: [] as string[], extras: {} };
    };
    if (dockerMode) {
      // The release folder and its image are kept together, so a rollback re-creates the
      // container from the same image and restarts the unit over it.
      const target = await composeRelease(dep.releaseId, dep.composeService);
      if (target.aux.length > 0) {
        await runRemoteScript(
          session, log, "Starting the Compose services",
          remote.dockerComposeUpScript({ composeFile: composeConfigFiles(home, project.slug, dep.releaseId).canonical, project: composeProject, services: target.aux }),
          300_000
        );
      }
      const container = remote.dockerContainerName(project.slug, undefined, scope);
      const env = await readReleaseEnv(session, home, project.slug, dep.releaseId, signal);
      await markSwitch(deploymentId);
      await runRemoteScript(
        session,
        log,
        "Switching the release",
        remote.dockerActivationScript({
          unit,
          container,
          candidate: `${container}-back`,
          release: { home, slug: project.slug, releaseId: dep.releaseId },
          networks: linked.networks,
          create: remote.dockerCreateCommand({
            container,
            image: remote.dockerImageTag(project.slug, dep.releaseId, false, scope),
            env,
            hostPort: dep.port === 0 ? null : dep.port,
            containerPort: withReleasePorts(project, dep).containerPort,
            portMappings: portMappingsFor(withReleasePorts(project, dep), dep),
            ...containerLimits(probe, server, projectLimits),
            ...target.extras,
          }),
        })
      );
    } else {
      await markSwitch(deploymentId);
      await runRemoteScript(
        session,
        log,
        "Switching the release",
        remote.activateProduction({
          home,
          slug: project.slug,
          releaseId: dep.releaseId,
          unit,
          unitDir: deps.unitDir,
          restoreUnitFile: previousUnitFile,
          stopContainer: previousUnitFile?.includes(CONTAINER_UNIT) ? remote.dockerContainerName(project.slug, undefined, scope) : undefined,
        })
      );
    }
    const waitSeconds = deps.healthTimeoutSeconds ?? project.healthDeployWaitSeconds;
    const ok = await healthy(session, log, unit, project.workloadKind === "worker" ? null : dep.port, project, waitSeconds).catch((err: unknown) => {
      // As on the deploy path: a check that cannot finish counts as unhealthy, so the restore below still runs.
      log.error(`The health check failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    });
    if (!ok) {
      await logJournal(session, log, unit);
      if (!previous) throw new DeployError("The older release did not become healthy, and there was no earlier live release to restore.");
      log.warn("Restoring the release that was live before");
      let restored = false;
      try {
        if (revertsToContainer(dockerMode, previousUnitFile)) {
          await restoreContainerRelease({
            session, log, label: "Restoring", project, previous, home, scope, unit,
            candidateSuffix: "-restore",
            networks: linked.networks,
            limits: containerLimits(probe, server, projectLimits),
          });
        } else {
          await runRemoteScript(
            session,
            log,
            "Restoring",
            (dockerMode ? removeContainer(remote.dockerContainerName(project.slug, undefined, scope)) : "") + remote.activateProduction({
              home,
              slug: project.slug,
              releaseId: previous.releaseId,
              unit,
              unitDir: deps.unitDir,
              restoreUnitFile: previousUnitFile,
            })
          );
        }
        restored = await healthy(session, log, unit, project.workloadKind === "worker" ? null : previous.port, project, Math.max(20, waitSeconds));
      } catch (e) {
        log.error(e instanceof Error ? e.message : String(e));
      }
      throw new DeployError(
        restored
          ? "The older release did not become healthy, so the release that was live before was restored."
          : "The older release did not become healthy, and the release that was live before could not be restored. Check the logs and the app on your server."
      );
    }

    // Once switched and healthy, cancellation is too late to undo production.
    await markCurrent(project.id, dep.id);
    log.info("Rollback complete. Database changes are not reversed.");
    await log.flush();
    await setState(deploymentId, "ready", { finishedAt: new Date() }, true);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error(message);
    await log.flush().catch(() => {});
    if (activationBegun && session) {
      await keepStopped(session, log, project, unitName(project.slug, undefined, scope), scope);
    }
    const canceled = (await stateOf(deploymentId)) === "canceled";
    await setState(deploymentId, canceled ? "canceled" : "error", { error: log.mask(message).slice(0, 500), finishedAt: new Date() });
    // The raw error can carry sealed env values, so the log only sees the masked form; the
    // stack goes to the operator's console only, masked the same way.
    if (!(err instanceof DeployError)) {
      console.error(`Rollback ${deploymentId} failed`, log.mask(err instanceof Error ? (err.stack ?? message) : message));
    }
  } finally {
    session?.close();
    await log.flush().catch(() => {});
  }
}
