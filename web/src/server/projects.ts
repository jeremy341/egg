import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { audit, auditKeyNames } from "@/server/audit";
import { pickCloneSettings, type CloneSettings } from "@/server/clone-settings";
import { refreshConfigSecurityForProject } from "@/server/config-security";
import { newId, open, seal } from "@/server/crypto";
import { getDb, schema, withLockRetry, type Db } from "@/server/db";
import { isUniqueViolation } from "@/server/db/errors";
import { pageLimit, selectDeploymentPage, type DeploymentFilter } from "@/server/deployment-page";
import { BUILD_LOCATIONS, DEPLOY_STRATEGIES, PULL_POLICIES, RUNTIMES, WORKLOAD_KINDS, DEPLOYMENT_MODES } from "@/server/db/schema";
import { assertAppNotStopped } from "@/server/deploy/app-state";
import { strategyRefusal } from "@/server/deploy/strategy";
import { IMAGE_REF_MAX, parseImageRef } from "@/server/deploy/image-ref";
import { assertCloneUrl, BuildError } from "@/server/deploy/build";
import { isValidSlug, slugify } from "@/server/deploy/layout";
import { ENV_KEY, RESERVED_ENV } from "@/server/deploy/runtime";
import { projectsThatMayHaveDiverged } from "@/server/reapply";
import { normalizeInternalDomain, servicePortsForProject, servicePortsSchema, type ServicePort } from "@/server/service-config";
import { assertRepoAccess, RepoAccessRefused } from "@/server/github/access";
import { GithubError, verifyGithubRepositoryBranch } from "@/server/github/app";
import { repoFromProject } from "@/server/root-detect";
import { HttpError, notFound } from "@/server/http";
import { moveDomainsToPort } from "@/server/domains";
import { getServerForUser } from "@/server/servers";
import { assertCleanupAllowsWork } from "@/server/cleanup-guards";
import { maintenanceBlocksUser } from "@/server/maintenance";
import { assertAccountCanWrite } from "@/server/account-standing";
import { projectReadableBy } from "@/server/project-roles";
import { assertProjectAccess, type ProjectLevel } from "@/server/permissions";
import { providerClientForUser, publicProviderClient, repositoryNameFromUrl, validateProviderSource } from "@/server/providers/connections";
import { genericGitEnvironment } from "@/server/providers/generic";
import { PREBUILT_COMPOSE_FILE_PATH, PREBUILT_COMPOSE_SERVICE } from "@/server/deploy/prebuilt-compose";

export type ProjectRow = typeof schema.projects.$inferSelect;
export type DeploymentRow = typeof schema.deployments.$inferSelect;

/** Hide the legacy compatibility port for portless workers at API boundaries. */
export function projectResponse(project: ProjectRow) {
  const { providerWebhookSecretEnc: _secret, ...safe } = project;
  void _secret;
  // A worker with a listen port (a webhook bot) exposes it; a portless worker stays closed.
  const listen = project.listenPort ?? (project.workloadKind === "worker" ? null : project.port);
  return { ...safe, port: listen, listenPort: listen, healthPath: project.workloadKind === "worker" ? null : project.healthPath };
}
export function deploymentResponse(deployment: DeploymentRow) {
  return { ...deployment, port: deployment.port === 0 ? null : deployment.port };
}

/** Previews get ports from this range so they never collide with production. */
export const PREVIEW_PORT_MIN = 20000;
export const PREVIEW_PORT_MAX = 29999;

const command = z
  .string()
  .trim()
  .max(500)
  .refine((v) => !/[\r\n]/.test(v), "Commands must be a single line")
  .nullable()
  .optional();

const rootDir = z
  .string()
  .trim()
  .max(200)
  .refine(
    (v) => !v.startsWith("/") && !v.split(/[\\/]/).includes(".."),
    "Root directory must be a relative path inside the repository"
  )
  .default(".");

/** A file path relative to the repository root, for Dockerfile and Compose file paths. */
const repoFilePath = z
  .string()
  .trim()
  .max(200)
  .refine(
    (v) => !v.startsWith("/") && !v.split(/[\\/]/).includes(".."),
    "Must be a relative path inside the repository"
  );

/** A Docker build stage name, as a Dockerfile's `FROM ... AS <name>` writes it. */
const dockerTargetStage = z
  .string()
  .trim()
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/, "Stage names use letters, digits, . _ and -, and do not start with . or -");

/** A glob path pattern a push must touch (include) or never count (exclude) for an auto-deploy. */
const watchPath = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (v) => !v.startsWith("/") && !v.split(/[\\/]/).includes("..") && !/[\u0000-\u001f]/.test(v),
    "Must be a relative path pattern inside the repository"
  );

/** Build arguments share the build shell's environment, so these are always set by Egg. */
const RESERVED_BUILD_ARGS = new Set(["PATH", "HOME", "EGG"]);

const buildArgsInput = z
  .record(z.string().min(1).max(100), z.string().max(10_000))
  .superRefine((args, ctx) => {
    for (const key of Object.keys(args)) {
      if (!ENV_KEY.test(key)) {
        ctx.addIssue({ code: "custom", message: `Invalid build argument name: ${key}` });
      } else if (RESERVED_BUILD_ARGS.has(key.toUpperCase())) {
        ctx.addIssue({ code: "custom", message: `That build argument name is set by Egg: ${key}` });
      }
    }
  })
  .nullable()
  .optional();

/** Seal each build-argument value for the project row; null when there is nothing to store. */
function sealBuildArgs(args: Record<string, string> | null, projectId: string): string | null {
  if (!args) return null;
  const sealed = Object.fromEntries(
    Object.entries(args).map(([key, value]) => [key, seal(value, `build-arg:${projectId}:${key}`)])
  );
  return Object.keys(sealed).length ? JSON.stringify(sealed) : null;
}

/** A git branch name. Every entry point uses this one rule, so a name that is refused in one place is refused everywhere. */
export const branch = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._/-]+$/, "Branch names may use letters, digits, . _ - and /")
  .refine((v) => !v.startsWith("-") && !v.includes(".."), "Invalid branch name");

/** Image apps default to port 80. Source apps run as a user, so they must use 1024 or higher (checked per app). */
export const IMAGE_DEFAULT_PORT = 80;
const SOURCE_MIN_PORT = 1024;

/** Checks an image reference and returns it trimmed, ready to store. */
export function checkImageRef(raw: string | null | undefined): string {
  if (!raw) throw new HttpError(400, "An image app needs an image reference, such as nginx:1.27.", "validation");
  const parsed = parseImageRef(raw);
  if (!parsed.ok) throw new HttpError(400, parsed.reason, "validation");
  return raw.trim();
}

/**
 * The registry login an image app may pull with: one of the owner's own logins, for the image's own
 * host, so a token for one registry is never sent to another. Returns the login's id.
 */
export async function imageLoginFor(userId: string, credentialId: string, imageRef: string): Promise<string> {
  const parsed = parseImageRef(imageRef);
  if (!parsed.ok) throw new HttpError(400, parsed.reason, "validation");
  const db = await getDb();
  const login = await db
    .select({ id: schema.registryCredentials.id, host: schema.registryCredentials.host })
    .from(schema.registryCredentials)
    .where(and(eq(schema.registryCredentials.id, credentialId), eq(schema.registryCredentials.userId, userId)))
    .get();
  if (!login) throw notFound("Registry login not found");
  if (login.host !== parsed.ref.host) {
    throw new HttpError(400, `That login is for ${login.host}, but the image is on ${parsed.ref.host}.`, "validation");
  }
  return login.id;
}

const port = z
  .number()
  .int()
  .min(1)
  .max(65535)
  .refine(
    (p) => p < PREVIEW_PORT_MIN || p > PREVIEW_PORT_MAX,
    `Ports ${PREVIEW_PORT_MIN} to ${PREVIEW_PORT_MAX} are reserved for previews`
  );

/** Lowercase Docker image references with an optional registry, tag, or sha256 digest. */
const dockerReference = z
  .string()
  .min(1)
  .max(500)
  .regex(
    /^(?:[a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]{1,5})\/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::[a-z0-9_][a-z0-9_.-]{0,127}|@sha256:[a-f0-9]{64})?$/,
    "Enter a lowercase Docker image reference with an optional tag or sha256 digest"
  )
  .refine((value) => !/[\s\u0000-\u001f\u007f]/.test(value), "Image references cannot contain spaces or control characters")
  .refine((value) => {
    if (!value.includes("/")) return true;
    const first = value.split("/")[0];
    const registryPort = /:([0-9]+)$/.exec(first);
    return !registryPort || (Number(registryPort[1]) > 0 && Number(registryPort[1]) <= 65535);
  }, "Registry ports must be between 1 and 65535");

const projectInputShape = z.object({
  serverId: z.string().min(1),
  name: z.string().trim().min(1).max(60),
  slug: z.string().trim().toLowerCase().optional(),
  /** Empty for an image app, which has no repository. */
  repoUrl: z.string().trim().max(300).default(""),
  repoFullName: z.string().trim().max(200).nullable().optional(),
  sourceProvider: z.enum(["github", "gitlab", "forgejo", "codeberg", "bitbucket", "generic"]).default("github"),
  providerConnectionId: z.string().min(1).max(64).nullable().optional(),
  installationId: z.number().int().positive().nullable().optional(),
  productionBranch: branch.default("main"),
  rootDir,
  /** Required for source projects. An image app runs as the "command" runtime, which only records the choice. */
  runtime: z.enum(RUNTIMES).optional(),
  workloadKind: z.enum(WORKLOAD_KINDS).default("web"),
  deploymentMode: z.enum(DEPLOYMENT_MODES).default("native"),
  deployStrategy: z.enum(DEPLOY_STRATEGIES).default("rolling"),
  /** Image mode only: the image reference, such as nginx:1.27 or ghcr.io/owner/app:1.2.0. */
  imageRef: z.string().trim().max(IMAGE_REF_MAX).nullable().optional(),
  /** Image mode only: when Docker pulls the image. Defaults to "auto". */
  pullPolicy: z.enum(PULL_POLICIES).optional(),
  /** Image mode only: the owner's registry login for a private image, for the image's own host. Null for a public image. */
  registryCredentialId: z.string().trim().min(1).max(64).nullable().optional(),
  /** Run this registry image directly; only used in Compose mode. */
  prebuiltImage: dockerReference.optional(),
  /** Dockerfile path relative to the repository root; used only in "dockerfile" mode. */
  dockerfilePath: repoFilePath.nullable().optional(),
  /** Compose file path relative to the repository root; used only in "compose" mode. */
  composeFilePath: repoFilePath.nullable().optional(),
  /** The Compose service that is deployed; used only in "compose" mode. */
  composeService: z.string().trim().max(100).nullable().optional(),
  /** Port the container image listens on; used only in Docker modes. */
  containerPort: port.nullable().optional(),
  /** Build stage to end the image at; used only in "dockerfile" mode. */
  dockerTargetStage: dockerTargetStage.nullable().optional(),
  /** Docker build arguments; used only in "dockerfile" mode. Values are sealed on save and never returned. */
  buildArgs: buildArgsInput,
  /** Glob path patterns a push must touch before an auto-deploy runs; empty matches every path. */
  watchPathsInclude: z.array(watchPath).max(50).nullable().optional(),
  /** Glob path patterns that never count towards an auto-deploy, even when an include pattern matched. */
  watchPathsExclude: z.array(watchPath).max(50).nullable().optional(),
  installCommand: command,
  buildCommand: command,
  startCommand: command,
  /** Run once per production release after the build and before it goes live. Never runs for previews or rollbacks. */
  releaseCommand: command,
  outputDir: z.string().trim().max(200).nullable().optional(),
  /** Where builds run: "container" (the default) or "github" (a GitHub Actions workflow uploads the release). */
  buildLocation: z.enum(BUILD_LOCATIONS).optional(),
  buildCacheEnabled: z.boolean().optional(),
  /** Fetch submodules signed in with the project's Git connection. Anyone who can push can then pull what it can read. */
  privateSubmodules: z.boolean().optional(),
  port: port.optional(),
  listenPort: port.nullable().optional(),
  healthPath: z.string().trim().max(200).regex(/^\//, "Must start with /").default("/"),
  autoDeploy: z.boolean().default(true),
  /** Adoption starts with auto-deploy off so the first release is manually confirmed. */
  adopted: z.boolean().default(false),
});

export const createProjectInput = projectInputShape.superRefine((input, ctx) => {
  if (input.prebuiltImage !== undefined && input.deploymentMode !== "compose") {
    ctx.addIssue({ code: "custom", path: ["prebuiltImage"], message: "Prebuilt images are only available in Compose mode." });
  }
  if (input.prebuiltImage === undefined && input.deploymentMode !== "image" && !input.repoUrl) {
    ctx.addIssue({ code: "custom", path: ["repoUrl"], message: "A repository URL is required unless you deploy a prebuilt image." });
  }
});

const wholeSeconds = (what: string, min: number, max: number) => {
  const message = `${what} must be a whole number of seconds from ${min} to ${max}.`;
  return z.number({ error: message }).int(message).min(min, message).max(max, message);
};

/** Health check timing. New projects start with the column defaults. */
export const healthCheckInput = {
  healthTimeoutSeconds: wholeSeconds("The answer timeout", 1, 30),
  /** Null follows the server's schedule. Under a minute would open an SSH session on the container almost constantly. */
  healthIntervalSeconds: wholeSeconds("The check interval", 60, 900).nullable(),
  healthDeployIntervalSeconds: wholeSeconds("The pause between deploy checks", 1, 30),
  healthDeployWaitSeconds: wholeSeconds("The deploy wait", 10, 600),
  /** Failed checks in a row before the running app counts as down. Also set with the alert settings. */
  alertFailures: z
    .number({ error: "Failed checks must be a whole number from 1 to 10." })
    .int("Failed checks must be a whole number.")
    .min(1, "Failed checks must be at least 1.")
    .max(10, "Failed checks cannot be above 10."),
};

/** Remove create-schema defaults before partial updates; otherwise omitted fields would reset saved settings. */
export const updateProjectInput = projectInputShape
  .omit({ serverId: true, slug: true, repoFullName: true, installationId: true, sourceProvider: true, providerConnectionId: true, adopted: true })
  .extend({
    repoUrl: projectInputShape.shape.repoUrl.removeDefault(),
    productionBranch: createProjectInput.shape.productionBranch.removeDefault(),
    rootDir: createProjectInput.shape.rootDir.removeDefault(),
    healthPath: createProjectInput.shape.healthPath.removeDefault(),
    autoDeploy: createProjectInput.shape.autoDeploy.removeDefault(),
    workloadKind: createProjectInput.shape.workloadKind.removeDefault(),
    deploymentMode: createProjectInput.shape.deploymentMode.removeDefault(),
    deployStrategy: createProjectInput.shape.deployStrategy.removeDefault(),
    /** Refuses deletion (and moving to the trash) while on. Set from the app's settings. */
    deletionProtected: z.boolean(),
    ...healthCheckInput,
    prebuiltImage: dockerReference.nullable().optional(),
  })
  .partial()
  .superRefine((input, ctx) => {
    if (input.prebuiltImage != null && input.deploymentMode !== undefined && input.deploymentMode !== "compose") {
      ctx.addIssue({ code: "custom", path: ["prebuiltImage"], message: "Prebuilt images are only available in Compose mode." });
    }
  });

export const updateGithubRepositoryInput = z.object({
  repoFullName: z
    .string()
    .trim()
    .min(3)
    .max(200)
    .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Use a GitHub repository full name like owner/name.")
    .describe("The GitHub repository full name, owner/name. Omit to keep the project's current repository.")
    .optional(),
  productionBranch: branch
    .describe("The production branch to deploy. Omit to keep the project's current branch.")
    .optional(),
}).strict();

export type CreateProjectInput = z.infer<typeof createProjectInput>;

export async function assertOwned(userId: string, projectId: string): Promise<ProjectRow> {
  const db = await getDb();
  const row = await db
    .select()
    .from(schema.projects)
    .where(and(eq(schema.projects.id, projectId), eq(schema.projects.userId, userId)))
    .get();
  if (!row) throw notFound("Project not found");
  return row;
}
export const getProjectForUser = assertOwned;

/** Load a project at the requested access level; unauthorized projects return 404 and missing roles return 403. */
export async function getProjectAtLevel(userId: string, projectId: string, level: ProjectLevel): Promise<ProjectRow> {
  await assertProjectAccess(userId, projectId, level);
  const db = await getDb();
  const row = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get();
  if (!row) throw notFound("Project not found");
  return row;
}

/** Explicitly scoped read access; callers must not return this row directly. */
export async function getReadableProject(userId: string, projectId: string): Promise<ProjectRow> {
  const db = await getDb();
  const project = await db.select().from(schema.projects).where(and(eq(schema.projects.id, projectId), projectReadableBy(userId))).get();
  if (!project) throw notFound("Project not found");
  return project;
}

/** Owner-only alias kept for the deploy actions that used to allow developer members. */
async function getDevelopableProject(userId: string, projectId: string): Promise<ProjectRow> {
  return getProjectAtLevel(userId, projectId, "edit");
}

export async function listProjects(userId: string) {
  const db = await getDb();
  // Projects are single-owner. This surface, the dashboard and v1 list_projects
  // all use the same owner predicate so their results agree.
  return db
    .select()
    .from(schema.projects)
    .where(projectReadableBy(userId))
    .orderBy(desc(schema.projects.createdAt));
}

/** Refuse an installation or repository the user's own GitHub account cannot read. */
async function assertGithubRepo(userId: string, installationId: number, repoFullName: string): Promise<void> {
  try {
    await assertRepoAccess(userId, installationId, repoFullName);
  } catch (e) {
    if (!(e instanceof GithubError)) throw e;
    if (e.status === 403 || e.status === 404) throw new RepoAccessRefused(e.message);
    throw new HttpError(502, e.message, "github");
  }
}

/** Bind client-supplied repository data to an installation the user linked; push routing depends on this name. */
async function assertGithubLinks(
  userId: string,
  input: { installationId?: number | null; repoUrl: string; repoFullName?: string | null }
) {
  if (input.repoFullName) {
    const path = new URL(input.repoUrl).pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
    if (path.toLowerCase() !== input.repoFullName.toLowerCase()) {
      throw new HttpError(400, "The repository name does not match the repository URL.", "validation");
    }
  }
  if (input.installationId) {
    // The token clones the URL, so the URL is what has to be checked.
    const repo = repoFromProject({ repoFullName: null, repoUrl: input.repoUrl });
    if (!repo) throw new HttpError(400, "A GitHub installation can only be used with a github.com repository.", "validation");
    await assertGithubRepo(userId, input.installationId, repo);
  }
}

/** A linked GitHub source can only be pointed at a branch in its stored repository. */
async function assertInstalledGithubBranch(
  userId: string,
  project: ProjectRow,
  branchName: string
): Promise<void> {
  if (project.installationId === null || !project.repoFullName) return;
  try {
    await assertRepoAccess(userId, project.installationId, project.repoFullName);
    await verifyGithubRepositoryBranch(project.installationId, project.repoFullName, branchName);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (err instanceof GithubError) {
      if (err.status === 403) throw new HttpError(403, err.message, "forbidden");
      if (err.status === 404) {
        throw new HttpError(
          400,
          `GitHub does not have a branch named "${branchName}" in ${project.repoFullName}.`,
          "validation"
        );
      }
    }
    throw new HttpError(502, "GitHub could not confirm that branch. Try again later.", "github");
  }
}

/**
 * Internal creation options. Not part of the public create schema: only the Score import sets `scoreFile`.
 */
export type CreateProjectOptions = { scoreFile?: boolean };

export async function createProject(userId: string, raw: unknown, options: CreateProjectOptions = {}): Promise<ProjectRow> {
  await assertAccountCanWrite(userId);
  const input = createProjectInput.parse(raw);
  const isImage = input.deploymentMode === "image";
  const prebuiltImage = input.prebuiltImage ?? null;
  const prebuilt = prebuiltImage !== null;
  const repoUrl = prebuilt ? `docker://${prebuiltImage}` : input.repoUrl;
  const sourceProvider = prebuilt ? "generic" : input.sourceProvider;
  if (!isImage && !prebuilt && !repoUrl) throw new HttpError(400, "Enter the repository URL.", "validation");
  if (!isImage && !prebuilt && !input.runtime) throw new HttpError(400, "Choose a runtime.", "validation");
  if (!isImage && (input.imageRef != null || input.pullPolicy !== undefined || input.registryCredentialId != null)) throw new HttpError(400, "Image settings apply only to image apps.", "validation");
  const imageRef = isImage ? checkImageRef(input.imageRef) : null;
  const registryCredentialId = imageRef && input.registryCredentialId ? await imageLoginFor(userId, input.registryCredentialId, imageRef) : null;
  if (input.port !== undefined && input.listenPort !== undefined && input.port !== input.listenPort) throw new HttpError(400, "Port and listenPort must agree.", "validation");
  const selectedPort = input.listenPort !== undefined ? input.listenPort : (input.port ?? (isImage ? IMAGE_DEFAULT_PORT : undefined));
  if (selectedPort != null && selectedPort < SOURCE_MIN_PORT && !isImage && !prebuilt) throw new HttpError(400, "Ports below 1024 need a container image. Choose 1024 or higher.", "validation");
  if (input.workloadKind === "web" && selectedPort == null) throw new HttpError(400, "A web project needs a port.", "validation");
  if (input.workloadKind === "worker" && input.runtime === "static") throw new HttpError(400, "Static sites need a web workload.", "validation");
  if (input.deploymentMode === "dockerfile" && !input.dockerfilePath) throw new HttpError(400, "A Dockerfile project needs the Dockerfile path.", "validation");
  if (input.deploymentMode === "compose" && !prebuilt && (!input.composeFilePath || !input.composeService)) throw new HttpError(400, "A Compose project needs the Compose file path and the service to run.", "validation");
  if (input.deploymentMode !== "native" && !prebuilt && input.buildLocation === "github") throw new HttpError(400, "Container projects build their image on your server. GitHub build settings are for native projects.", "validation");
  const db = await getDb();
  await getServerForUser(userId, input.serverId);
  let providerRepoName = prebuilt ? null : input.repoFullName ?? null;

  if (isImage || prebuilt) {
    // Image apps and prebuilt Compose projects have no repository to verify.
    providerRepoName = null;
  } else if (sourceProvider === "github") {
    if (input.providerConnectionId) throw new HttpError(400, "GitHub uses an installation, not a provider connection.", "validation");
    try { assertCloneUrl(repoUrl); } catch (e) {
      if (e instanceof BuildError) throw new HttpError(400, e.message, "validation");
      throw e;
    }
    await assertGithubLinks(userId, { ...input, repoUrl });
  } else if (sourceProvider === "generic") {
    if (input.providerConnectionId || input.installationId || input.buildLocation === "github") throw new HttpError(400, "Generic Git supports public HTTPS only.", "validation");
    try { await genericGitEnvironment(repoUrl); } catch { throw new HttpError(400, "Enter a public HTTPS repository on a public host.", "validation"); }
  } else {
    if (input.installationId || input.buildLocation === "github") throw new HttpError(400, "GitHub build settings cannot be used for this provider.", "validation");
    const api = input.providerConnectionId ? await providerClientForUser(userId, input.providerConnectionId, sourceProvider) : publicProviderClient(sourceProvider, repoUrl);
    providerRepoName ??= repositoryNameFromUrl(repoUrl);
    await validateProviderSource(api, { repoFullName: providerRepoName, repoUrl, productionBranch: input.productionBranch }, !input.providerConnectionId);
  }

  const slug = input.slug ? input.slug : slugify(input.name);
  if (!isValidSlug(slug)) {
    throw new HttpError(
      400,
      "The project name must use lowercase letters, digits and hyphens (up to 40).",
      "validation"
    );
  }
  // Preview and job services are named egg-<slug>-pv-<id8> and egg-<slug>-job-<id8>;
  // a project with a matching suffix would own the same unit file stem as
  // another project's live service, so the name is refused up front.
  if (/-(?:pv|job)-[0-9a-f]{8}$/.test(slug)) {
    throw new HttpError(
      400,
      'The project name cannot end with "-pv-" or "-job-" and eight characters, like "-pv-1a2b3c4d". Choose another name.',
      "validation"
    );
  }

  const mine = await db
    .select({ slug: schema.projects.slug })
    .from(schema.projects)
    .where(eq(schema.projects.userId, userId));
  if (mine.some((p) => p.slug === slug)) {
    throw new HttpError(409, `You already have a project called "${slug}".`, "conflict");
  }

  const id = newId();
  const now = new Date();
  // The port check and the insert are one write transaction, so two requests for the same
  // port cannot both pass the check before either row exists.
  await withLockRetry(() => db.transaction(async (tx) => {
    await assertCleanupAllowsWork(tx, userId);
    // Derived names on the server (systemd unit, container, ~/.egg/<slug> folder, image,
    // Compose project) are built from the slug alone, so two projects with the same slug
    // on one server would silently kill each other's units. A slug is unique per server,
    // not just per user.
    const onServer = await tx
      .select({ id: schema.projects.id })
      .from(schema.projects)
      .where(and(eq(schema.projects.serverId, input.serverId), eq(schema.projects.slug, slug)));
    if (onServer.length > 0) {
      throw new HttpError(409, `A project called "${slug}" already runs on this server. Slugs are unique per server, so choose another name.`, "conflict");
    }
    await assertNoDeletedAppLeftBehind(tx, input.serverId, slug);
    if (selectedPort != null) await assertPortFree(
      tx,
      input.serverId,
      selectedPort,
      `Port ${selectedPort} is already used by another project on this server.`
    );
    await tx.insert(schema.projects).values({
      id,
      userId,
      serverId: input.serverId,
      slug,
      name: input.name,
      repoUrl,
      repoFullName: providerRepoName,
      sourceProvider,
      providerConnectionId: prebuilt ? null : input.providerConnectionId ?? null,
      installationId: prebuilt ? null : input.installationId ?? null,
      productionBranch: input.productionBranch,
      rootDir: input.rootDir,
      runtime: input.runtime ?? "command",
      workloadKind: input.workloadKind,
      deploymentMode: input.deploymentMode,
      deployStrategy: input.deployStrategy,
      imageRef,
      pullPolicy: input.pullPolicy ?? "auto",
      registryCredentialId,
      // Container settings only mean something in Docker modes; native projects
      // store none, so switching modes never leaves stale file paths behind.
      dockerfilePath: input.deploymentMode === "dockerfile" ? input.dockerfilePath ?? null : null,
      composeFilePath: input.deploymentMode === "compose"
        ? prebuilt
          ? input.composeFilePath?.replace(/\\/g, "/") || PREBUILT_COMPOSE_FILE_PATH
          : input.composeFilePath ?? null
        : null,
      composeService: input.deploymentMode === "compose"
        ? prebuilt
          ? input.composeService || PREBUILT_COMPOSE_SERVICE
          : input.composeService ?? null
        : null,
      scoreFile: options.scoreFile === true,
      prebuiltImage,
      // An image app's own port can differ from the port Egg publishes on the server (nginx listens on 80).
      containerPort: isImage ? (input.containerPort ?? selectedPort ?? null) : input.deploymentMode === "native" ? null : input.containerPort ?? null,
      dockerTargetStage: input.deploymentMode === "dockerfile" ? input.dockerTargetStage ?? null : null,
      buildArgs: input.deploymentMode === "dockerfile" ? sealBuildArgs(input.buildArgs ?? null, id) : null,
      watchPathsInclude: JSON.stringify(input.watchPathsInclude ?? []),
      watchPathsExclude: JSON.stringify(input.watchPathsExclude ?? []),
      installCommand: input.installCommand || null,
      buildCommand: input.buildCommand || null,
      startCommand: input.startCommand || null,
      releaseCommand: input.releaseCommand || null,
      outputDir: input.outputDir || null,
      buildLocation: prebuilt ? "container" : input.buildLocation ?? "container",
      buildCacheEnabled: input.buildCacheEnabled ?? false,
      port: selectedPort ?? 0,
      listenPort: selectedPort ?? null,
      healthPath: input.healthPath,
      autoDeploy: isImage || prebuilt || sourceProvider !== "github" || input.adopted ? false : input.autoDeploy,
      createdAt: now,
      updatedAt: now,
    }).catch((err: unknown) => {
      // The slug and port pre-checks can still race a concurrent create; the
      // unique indexes have the final word, and every collision must surface as
      // a clean conflict naming the real loser, not a raw database error.
      if (isUniqueViolation(err)) {
        throw createProjectConflict(err, slug, `Port ${selectedPort} is already used by another project on this server.`);
      }
      throw err;
    });
  }));
  await audit(userId, "project.create", id, { name: input.name });
  await refreshConfigSecurityForProject(id);
  return assertOwned(userId, id);
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Walks the error chain for the first unique-violation message, like isUniqueViolation. */
function uniqueViolationMessage(err: unknown): string {
  let e: unknown = err;
  for (let i = 0; i < 4 && e; i++) {
    const message = String((e as { message?: unknown }).message ?? "");
    if (/UNIQUE constraint failed/i.test(message)) return message;
    e = (e as { cause?: unknown }).cause;
  }
  return "";
}

/** Maps a unique-index violation from the project insert to the matching conflict message. */
/**
 * An app deleted without removing it from the server still has its service and folders there, named after its
 * slug. A new app with that name would take them over, files and data included.
 */
async function assertNoDeletedAppLeftBehind(tx: Pick<Db, "select">, serverId: string, slug: string) {
  const trashed = await tx.select({ payload: schema.projectTrash.payload }).from(schema.projectTrash)
    .where(and(eq(schema.projectTrash.serverId, serverId), eq(schema.projectTrash.slug, slug)));
  const onServer = trashed.some(({ payload }) =>
    (JSON.parse(payload) as { deployments: Array<{ state: string; cleanedUp: boolean; activationStartedAt: unknown }> })
      .deployments.some((d) => !d.cleanedUp && (d.state === "ready" || d.activationStartedAt)));
  if (onServer) {
    throw new HttpError(409, `A deleted app called "${slug}" is still on this server. Choose another name, or restore that app and delete it with removal from the server.`, "conflict");
  }
}

function createProjectConflict(err: unknown, slug: string, portMessage: string): HttpError {
  const message = uniqueViolationMessage(err);
  if (/projects_server_slug_idx|projects\.server_id, projects\.slug/.test(message)) {
    return new HttpError(409, `A project called "${slug}" already runs on this server. Slugs are unique per server, so choose another name.`, "conflict");
  }
  if (/projects_server_listen_port_idx|listen_port/.test(message)) {
    return new HttpError(409, portMessage, "conflict");
  }
  return new HttpError(409, `You already have a project called "${slug}".`, "conflict");
}

/** 409 when another project on this server already has the port. Call inside the write transaction. */
export async function assertPortFree(tx: Tx, serverId: string, port: number, message: string, exceptId?: string) {
  const taken = await tx
    .select({ id: schema.projects.id })
    .from(schema.projects)
    .where(and(eq(schema.projects.serverId, serverId), eq(schema.projects.listenPort, port)));
  if (taken.some((p) => p.id !== exceptId)) throw new HttpError(409, message, "conflict");
  // A one-click database holds its loopback port on the server too.
  const database = await tx
    .select({ name: schema.databases.name })
    .from(schema.databases)
    .where(and(eq(schema.databases.serverId, serverId), eq(schema.databases.hostPort, port)))
    .get();
  if (database) throw new HttpError(409, `Port ${port} is used by the database ${database.name} on this server.`, "conflict");
  // A service with several listeners also holds its second and later ports.
  const listeners = await tx.select().from(schema.projects).where(eq(schema.projects.serverId, serverId));
  if (listeners.some((p) => p.id !== exceptId && servicePortsForProject(p).some((s) => s.servicePort === port))) {
    throw new HttpError(409, message, "conflict");
  }
}

export async function updateProject(userId: string, projectId: string, raw: unknown) {
  await assertAccountCanWrite(userId);
  const input = updateProjectInput.parse(raw);
  const project = await getProjectAtLevel(userId, projectId, "edit");
  const prebuiltImageTouched = input.prebuiltImage !== undefined;
  const prebuiltImageChanged = prebuiltImageTouched && input.prebuiltImage !== project.prebuiltImage;
  const selectedPrebuiltImage = prebuiltImageTouched ? input.prebuiltImage : project.prebuiltImage;
  const hasPrebuiltImage = selectedPrebuiltImage !== null && selectedPrebuiltImage !== undefined;
  const clearingPrebuiltImage = input.prebuiltImage === null && project.prebuiltImage !== null;
  const selectedMode = input.deploymentMode ?? project.deploymentMode;

  if (hasPrebuiltImage && selectedMode !== "compose") throw new HttpError(400, "Prebuilt images are only available in Compose mode.", "validation");
  if (clearingPrebuiltImage) {
    if (!input.repoUrl || input.repoUrl.startsWith("docker://")) {
      throw new HttpError(400, "Provide a repository URL when clearing the prebuilt image.", "validation");
    }
    try { await genericGitEnvironment(input.repoUrl); }
    catch { throw new HttpError(400, "Enter a public HTTPS repository on a public host.", "validation"); }
  } else if (input.repoUrl !== undefined) {
    throw new HttpError(400, "A repository URL can only be supplied when clearing a prebuilt image.", "validation");
  }

  if (!hasPrebuiltImage && input.productionBranch !== undefined && project.sourceProvider === "github") {
    await assertInstalledGithubBranch(userId, project, input.productionBranch);
  }
  if (!hasPrebuiltImage && input.autoDeploy && project.sourceProvider !== "github" && !project.providerWebhookSecretEnc) throw new HttpError(400, "Configure a provider webhook before enabling automatic deployments.", "validation");
  if (input.workloadKind && input.workloadKind !== project.workloadKind) throw new HttpError(400, "Create a separate project to change between a web service and a worker.", "validation");
  if (input.port !== undefined && input.listenPort !== undefined && input.port !== input.listenPort) throw new HttpError(400, "Port and listenPort must agree.", "validation");
  const selectedPort = input.listenPort !== undefined ? input.listenPort : input.port;
  // Workers may set or clear their listen port; a web project keeps a port at all times.
  const portTouched = input.port !== undefined || input.listenPort !== undefined;
  if (project.workloadKind === "web" && portTouched && selectedPort === null) throw new HttpError(400, "A web project needs a port.", "validation");
  if (project.workloadKind === "worker" && input.runtime === "static") throw new HttpError(400, "Static sites need a web workload.", "validation");
  const isImage = selectedMode === "image";
  if (isImage) {
    if (input.autoDeploy) throw new HttpError(400, "Image apps deploy when you ask. There is no push to watch.", "validation");
    const nextRef = input.imageRef !== undefined ? checkImageRef(input.imageRef) : project.imageRef;
    if (!nextRef) throw new HttpError(400, "An image app needs an image reference, such as nginx:1.27.", "validation");
    // A changed image keeps its login only while the login is still for the image's host.
    const nextLogin = input.registryCredentialId !== undefined ? input.registryCredentialId : project.registryCredentialId;
    if (nextLogin && (input.registryCredentialId !== undefined || input.imageRef !== undefined)) await imageLoginFor(userId, nextLogin, nextRef);
  } else if (input.imageRef != null || input.pullPolicy !== undefined || input.registryCredentialId != null) {
    throw new HttpError(400, "Image settings apply only to image apps.", "validation");
  }
  if (selectedPort != null && selectedPort < SOURCE_MIN_PORT && !isImage && !hasPrebuiltImage) throw new HttpError(400, "Ports below 1024 need a container image. Choose 1024 or higher.", "validation");
  const refusal = strategyRefusal({ strategy: input.deployStrategy ?? project.deployStrategy, hasVolume: project.hasVolumes && selectedMode === "compose" });
  if (refusal) throw new HttpError(400, refusal, "validation");
  const deployWait = input.healthDeployWaitSeconds ?? project.healthDeployWaitSeconds;
  if ((input.healthDeployIntervalSeconds ?? project.healthDeployIntervalSeconds) >= deployWait) {
    throw new HttpError(400, `The pause between deploy checks must be shorter than the deploy wait (${deployWait} seconds).`, "validation");
  }
  const selectedBuildLocation = hasPrebuiltImage ? "container" : input.buildLocation ?? project.buildLocation;
  const supportsBuildCredentials =
    project.sourceProvider === "github" && selectedMode === "native" && selectedBuildLocation === "github";
  const resetBuildCredentials =
    !supportsBuildCredentials ||
    (input.buildLocation !== undefined && input.buildLocation !== project.buildLocation) ||
    (input.deploymentMode !== undefined && input.deploymentMode !== project.deploymentMode);
  const selectedComposeFilePath = hasPrebuiltImage
    ? input.composeFilePath || project.composeFilePath || PREBUILT_COMPOSE_FILE_PATH
    : input.composeFilePath ?? project.composeFilePath;
  const selectedComposeService = hasPrebuiltImage
    ? input.composeService || project.composeService || PREBUILT_COMPOSE_SERVICE
    : input.composeService ?? project.composeService;
  if (selectedMode === "compose" && selectedComposeFilePath == null) throw new HttpError(400, "A Compose project needs the Compose file path.", "validation");
  if (selectedMode === "compose" && selectedComposeService == null) throw new HttpError(400, "A Compose project needs the service to run.", "validation");
  if (!hasPrebuiltImage && selectedMode !== "native" && selectedBuildLocation === "github") throw new HttpError(400, "Container projects build their image on your server. GitHub build settings are for native projects.", "validation");
  if (project.sourceProvider !== "github" && selectedBuildLocation === "github") throw new HttpError(400, "GitHub build settings cannot be used for this provider.", "validation");
  const db = await getDb();

  const clean = Object.fromEntries(
    Object.entries(input).filter(([, v]) => v !== undefined)
  ) as Partial<typeof schema.projects.$inferInsert>;
  if (prebuiltImageChanged && selectedPrebuiltImage) {
    clean.repoUrl = `docker://${selectedPrebuiltImage}`;
  }
  if (hasPrebuiltImage) {
    clean.sourceProvider = "generic";
    clean.providerConnectionId = null;
    clean.installationId = null;
    clean.repoFullName = null;
    clean.autoDeploy = false;
    clean.buildLocation = "container";
    clean.composeFilePath = selectedComposeFilePath?.replace(/\\/g, "/");
    clean.composeService = selectedComposeService;
  }
  if (clearingPrebuiltImage) {
    clean.prebuiltImage = null;
    clean.repoUrl = input.repoUrl!;
    clean.autoDeploy = false;
  }
  if (input.buildArgs !== undefined) clean.buildArgs = sealBuildArgs(input.buildArgs, project.id);
  if (input.releaseCommand !== undefined) clean.releaseCommand = input.releaseCommand || null;
  if (input.watchPathsInclude !== undefined) clean.watchPathsInclude = JSON.stringify(input.watchPathsInclude ?? []);
  if (input.watchPathsExclude !== undefined) clean.watchPathsExclude = JSON.stringify(input.watchPathsExclude ?? []);
  if (portTouched) {
    if (selectedPort != null) { clean.port = selectedPort; clean.listenPort = selectedPort; }
    else if (project.workloadKind === "worker") { clean.port = 0; clean.listenPort = null; }
    if (project.servicePorts != null) {
      const ports = servicePortsForProject(project);
      if (selectedPort == null) {
        clean.servicePorts = JSON.stringify([]);
      } else {
        const primary = ports[0] ?? {
          containerPort: project.containerPort ?? selectedPort,
          servicePort: selectedPort,
          protocol: "TCP" as const,
        };
        ports[0] = {
          ...primary,
          containerPort: project.deploymentMode === "native" ? selectedPort : primary.containerPort,
          servicePort: selectedPort,
        };
        clean.servicePorts = JSON.stringify(ports);
      }
    }
  }
  if (!isImage) {
    // Image settings only mean something for an image app. A registry login is kept by its owner, not by the app.
    clean.imageRef = null;
    clean.pullPolicy = "auto";
    clean.registryCredentialId = null;
  }
  if (selectedMode === "native") {
    // Container settings only mean something in Docker modes; keep the stored
    // set in step with the mode so switching back never resurrects stale paths.
    clean.dockerfilePath = null;
    clean.composeFilePath = null;
    clean.composeService = null;
    clean.containerPort = null;
    if (project.servicePorts != null || clean.servicePorts != null) {
      const currentPorts = typeof clean.servicePorts === "string"
        ? servicePortsSchema.parse(JSON.parse(clean.servicePorts))
        : servicePortsForProject(project);
      clean.servicePorts = JSON.stringify(currentPorts.map((port) => ({
        ...port,
        containerPort: port.servicePort,
      })));
    }
    clean.dockerTargetStage = null;
    clean.buildArgs = null;
  }
  const newPort = selectedPort != null && selectedPort !== project.port ? selectedPort : null;
  await withLockRetry(() => db.transaction(async (tx) => {
    await assertCleanupAllowsWork(tx, userId, projectId);
    if (newPort !== null || (portTouched && selectedPort === null && project.listenPort != null)) {
      // A queued or running deployment pins the old port: changing it under the
      // worker lets a second project claim the freed port and end up with the
      // old release listening on it.
      const active = await tx
        .select({ id: schema.deployments.id })
        .from(schema.deployments)
        .where(and(
          eq(schema.deployments.projectId, project.id),
          inArray(schema.deployments.state, ["queued", "building", "deploying"]),
        ))
        .get();
      if (active) {
        throw new HttpError(409, "A deployment is still running for this project. Wait for it to finish before changing its port.", "conflict");
      }
      if (newPort !== null) {
        await assertPortFree(tx, project.serverId, newPort, `Port ${newPort} is already used on this server.`, project.id);
      }
    }
    await tx
      .update(schema.projects)
      .set({ ...clean, updatedAt: new Date() })
      .where(eq(schema.projects.id, project.id))
      .catch((err: unknown) => {
        // The pre-check races a concurrent update only in theory (one writer at a
        // time in SQLite), but a unique violation must surface as a clean
        // conflict, not a raw database error.
        if (isUniqueViolation(err)) {
          throw new HttpError(409, `Port ${newPort} is already used on this server.`, "conflict");
        }
        throw err;
      });
    // Credentials are only valid for a native project whose release is built on GitHub.
    // Revoke them in the same transaction when settings move the project away from that path.
    if (resetBuildCredentials) {
      await tx.delete(schema.buildCredentials).where(eq(schema.buildCredentials.projectId, project.id));
    }
    // Nest holds the real port mapping: a domain left on the old port must say so.
    if (newPort !== null) await moveDomainsToPort(tx, project.id, newPort);
  }));
  await audit(userId, "project.update", project.id, { fields: Object.keys(clean).join(", ") });
  await refreshConfigSecurityForProject(projectId);
  return getProjectAtLevel(userId, projectId, "edit");
}

/** Replace a service's listener list and/or its recorded internal DNS name. */
export async function updateServiceConfiguration(
  userId: string,
  projectId: string,
  changes: { ports?: ServicePort[]; internalDomain?: string | null }
) {
  await assertAccountCanWrite(userId);
  if (changes.ports === undefined && changes.internalDomain === undefined) {
    throw new HttpError(400, "Send ports, domain, or both to change.", "validation");
  }

  const project = await getProjectAtLevel(userId, projectId, "edit");
  const ports = changes.ports === undefined ? undefined : servicePortsSchema.parse(changes.ports);
  const internalDomain = changes.internalDomain === undefined
    ? undefined
    : changes.internalDomain === null ? null : normalizeInternalDomain(changes.internalDomain);
  const db = await getDb();
  const clean: Partial<typeof schema.projects.$inferInsert> = {};
  let portsChanged = false;
  let newPort: number | null = null;

  if (ports !== undefined) {
    if (project.workloadKind === "web" && ports.length === 0) {
      throw new HttpError(400, "A web service needs at least one exposed port.", "validation");
    }
    if (project.deploymentMode === "native" && ports.some((port) => port.containerPort !== port.servicePort)) {
      throw new HttpError(400, "Native Egg services listen on their configured port directly, so containerPort and servicePort must match.", "validation");
    }
    if (project.deploymentMode !== "image" && ports.some((port) => port.servicePort < SOURCE_MIN_PORT)) {
      throw new HttpError(400, "Ports below 1024 need a container image. Choose 1024 or higher.", "validation");
    }
    if (ports.length === 0) {
      clean.port = 0;
      clean.listenPort = null;
      clean.containerPort = null;
    } else {
      const primary = ports[0]!;
      clean.port = primary.servicePort;
      clean.listenPort = primary.servicePort;
      clean.containerPort = project.deploymentMode === "native" ? null : primary.containerPort;
      newPort = primary.servicePort !== project.port ? primary.servicePort : null;
    }
    clean.servicePorts = JSON.stringify(ports);
    portsChanged = project.servicePorts === null || JSON.stringify(ports) !== JSON.stringify(servicePortsForProject(project));
  }
  if (internalDomain !== undefined) clean.internalDomain = internalDomain;

  await withLockRetry(() => db.transaction(async (tx) => {
    await assertCleanupAllowsWork(tx, userId, projectId);
    if (portsChanged) {
      if (ports?.length === 0) {
        const linked = await tx.select({ id: schema.domains.id }).from(schema.domains).where(eq(schema.domains.projectId, project.id));
        if (linked.length > 0) {
          throw new HttpError(409, "Detach this service's domains before removing its last port.", "conflict");
        }
      }
      const active = await tx
        .select({ id: schema.deployments.id })
        .from(schema.deployments)
        .where(and(
          eq(schema.deployments.projectId, project.id),
          inArray(schema.deployments.state, ["queued", "building", "deploying"]),
        ))
        .get();
      if (active) {
        throw new HttpError(409, "A deployment is still running for this service. Wait for it to finish before changing its ports.", "conflict");
      }
      if (ports && ports.length > 0) {
        const requested = new Set(ports.map((port) => port.servicePort));
        const existingProjects = await tx.select().from(schema.projects).where(eq(schema.projects.serverId, project.serverId));
        for (const existing of existingProjects) {
          if (existing.id === project.id) continue;
          if (servicePortsForProject(existing).some((port) => requested.has(port.servicePort))) {
            throw new HttpError(409, "One of those ports is already used by another project on this server.", "conflict");
          }
        }
        // assertPortFree below sees only a changed first port; a database can hold any of them.
        const database = await tx
          .select({ name: schema.databases.name, port: schema.databases.hostPort })
          .from(schema.databases)
          .where(and(eq(schema.databases.serverId, project.serverId), inArray(schema.databases.hostPort, [...requested])))
          .get();
        if (database) throw new HttpError(409, `Port ${database.port} is used by the database ${database.name} on this server.`, "conflict");
        const deployments = await tx
          .select({ projectId: schema.deployments.projectId, env: schema.deployments.env, port: schema.deployments.port })
          .from(schema.deployments)
          .innerJoin(schema.projects, eq(schema.deployments.projectId, schema.projects.id))
          .where(eq(schema.projects.serverId, project.serverId));
        if (deployments.some((deployment) =>
          deployment.port > 0 && requested.has(deployment.port) &&
          (deployment.projectId !== project.id || deployment.env === "preview")
        )) {
          throw new HttpError(409, "One of those ports is still used by a deployment on this server.", "conflict");
        }
      }
      if (newPort !== null) {
        await assertPortFree(tx, project.serverId, newPort, `Port ${newPort} is already used on this server.`, project.id);
      }
    }
    if (internalDomain) {
      const existing = await tx
        .select({ id: schema.projects.id })
        .from(schema.projects)
        .where(and(eq(schema.projects.serverId, project.serverId), eq(schema.projects.internalDomain, internalDomain)))
        .get();
      if (existing && existing.id !== project.id) {
        throw new HttpError(409, "That internal domain is already assigned to another service on this server.", "conflict");
      }
    }
    await tx
      .update(schema.projects)
      .set({ ...clean, updatedAt: new Date() })
      .where(eq(schema.projects.id, project.id))
      .catch((err: unknown) => {
        if (isUniqueViolation(err)) {
          if (internalDomain) throw new HttpError(409, "That internal domain is already assigned to another service on this server.", "conflict");
          throw new HttpError(409, "One of those ports is already used on this server.", "conflict");
        }
        throw err;
      });
    if (newPort !== null) await moveDomainsToPort(tx, project.id, newPort);
  }));

  await audit(userId, "project.update", project.id, {
    fields: [ports !== undefined ? "ports" : null, internalDomain !== undefined ? "domain" : null].filter(Boolean).join(", "),
  });
  return getProjectAtLevel(userId, projectId, "edit");
}

/** Change a project's GitHub source after checking repository access and the selected branch. */
export async function updateProjectGithubRepository(userId: string, projectId: string, raw: unknown) {
  await assertAccountCanWrite(userId);
  const input = updateGithubRepositoryInput.parse(raw);
  if (input.repoFullName === undefined && input.productionBranch === undefined) {
    throw new HttpError(400, "Set a GitHub repository or production branch to change.", "validation");
  }

  const project = await getProjectForUser(userId, projectId);
  if (project.sourceProvider !== "github" || project.deploymentMode === "image") {
    throw new HttpError(400, "This project does not use a GitHub repository.", "validation");
  }
  const repoFullName = input.repoFullName ?? project.repoFullName;
  if (!repoFullName) {
    throw new HttpError(400, "Set a GitHub repository before changing its production branch.", "validation");
  }
  if (project.installationId) await assertGithubRepo(userId, project.installationId, repoFullName);

  const productionBranch = input.productionBranch ?? project.productionBranch;
  let repository: { fullName: string; cloneUrl: string };
  try {
    repository = await verifyGithubRepositoryBranch(
      project.installationId,
      repoFullName,
      productionBranch,
    );
  } catch (error) {
    if (error instanceof GithubError) {
      if (error.status === 403) throw new HttpError(403, "GitHub denied access to that repository.", "github");
      if (error.status === 404) {
        throw new HttpError(400, "That repository and branch are not available through the project's GitHub connection.", "validation");
      }
      throw new HttpError(502, "Could not verify the repository and branch with GitHub.", "github");
    }
    throw error;
  }

  const changes: Partial<typeof schema.projects.$inferInsert> = {};
  if (project.repoFullName !== repository.fullName) changes.repoFullName = repository.fullName;
  if (project.repoUrl !== repository.cloneUrl) changes.repoUrl = repository.cloneUrl;
  if (project.productionBranch !== productionBranch) changes.productionBranch = productionBranch;
  const fields = Object.keys(changes);
  if (fields.length === 0) return project;

  const db = await getDb();
  await withLockRetry(() => db.transaction(async (tx) => {
    await assertCleanupAllowsWork(tx, userId, projectId);
    await tx
      .update(schema.projects)
      .set({ ...changes, updatedAt: new Date() })
      .where(eq(schema.projects.id, project.id));
  }));
  await audit(userId, "project.update", project.id, { fields: fields.join(", ") });
  return getProjectForUser(userId, projectId);
}

// ------------------------------------------------------------ environment

export const envInput = z.object({
  key: z
    .string()
    .trim()
    .regex(ENV_KEY, "Names use letters, digits and underscores, and do not start with a digit")
    .max(100)
    .refine((k) => !RESERVED_ENV.has(k.toUpperCase()), "That name is set by Egg"),
  value: z.string().max(10_000),
  target: z.enum(["all", "production", "preview"]).default("all"),
});

export async function setEnvVar(userId: string, projectId: string, raw: unknown) {
  const input = envInput.parse(raw);
  const project = await getProjectAtLevel(userId, projectId, "edit");
  const db = await getDb();

  await withLockRetry(() => db.transaction(async (tx) => {
    // Checked inside the write, so a ban that lands just before it is still refused.
    await assertAccountCanWrite(userId, { db: tx });
    await assertCleanupAllowsWork(tx, userId, project.id);
    const valueEnc = seal(input.value, `env:${project.id}:${input.key}:${input.target}`);
    // Only a genuinely new variable consumes the 100-variable budget. The
    // existence check, the count and the write all live in the same write
    // transaction (BEGIN IMMEDIATE), so two concurrent different keys cannot
    // both see a free slot and push the project past the cap.
    const existing = await tx
      .select({ id: schema.envVars.id })
      .from(schema.envVars)
      .where(
        and(
          eq(schema.envVars.projectId, project.id),
          eq(schema.envVars.key, input.key),
          eq(schema.envVars.target, input.target)
        )
      )
      .get();
    if (!existing) {
      const count = await tx
        .select({ n: sql<number>`count(*)` })
        .from(schema.envVars)
        .where(eq(schema.envVars.projectId, project.id))
        .get();
      if ((count?.n ?? 0) >= 100) {
        throw new HttpError(400, "A project can have up to 100 variables.", "limit");
      }
    }
    // One upsert: concurrent same-key writes collapse to a single row (last
    // write wins) instead of one succeeding and the other failing on the index.
    await tx.insert(schema.envVars).values({
      id: newId(),
      projectId: project.id,
      key: input.key,
      valueEnc,
      target: input.target,
      createdAt: new Date(),
    }).onConflictDoUpdate({
      target: [schema.envVars.projectId, schema.envVars.key, schema.envVars.target],
      set: { valueEnc },
    });
  }));
  await audit(userId, "env.set", project.id, { name: input.key, target: input.target });
}

/** Names and targets only. Values are never sent back to the browser. */
export async function listEnvVars(userId: string, projectId: string) {
  const project = await getProjectAtLevel(userId, projectId, "view");
  const db = await getDb();
  const rows = await db
    .select({ id: schema.envVars.id, key: schema.envVars.key, target: schema.envVars.target })
    .from(schema.envVars)
    .where(eq(schema.envVars.projectId, project.id))
    .orderBy(schema.envVars.key);
  return rows;
}

const envBatchInput = z.array(envInput).max(100).superRefine((entries, ctx) => {
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    const key = entry.key + "\u0000" + entry.target;
    if (seen.has(key)) ctx.addIssue({ code: "custom", path: [index, "key"], message: "Each key and target may appear once." });
    seen.add(key);
  });
});

/** Merge a batch of variables atomically under the project's 100-variable cap. */
export async function mergeEnvVars(userId: string, projectId: string, raw: unknown) {
  const entries = envBatchInput.parse(raw);
  const project = await assertOwned(userId, projectId);
  const db = await getDb();

  await withLockRetry(() => db.transaction(async (tx) => {
    await assertAccountCanWrite(userId, { db: tx });
    await assertCleanupAllowsWork(tx, userId, project.id);
    const existing = await tx
      .select({ key: schema.envVars.key, target: schema.envVars.target })
      .from(schema.envVars)
      .where(eq(schema.envVars.projectId, project.id));
    const existingKeys = new Set(existing.map((entry) => entry.key + "\u0000" + entry.target));
    const added = entries.filter((entry) => !existingKeys.has(entry.key + "\u0000" + entry.target)).length;
    if (existing.length + added > 100) {
      throw new HttpError(400, "A project can have up to 100 variables.", "limit");
    }

    for (const entry of entries) {
      const valueEnc = seal(entry.value, "env:" + project.id + ":" + entry.key + ":" + entry.target);
      await tx.insert(schema.envVars).values({
        id: newId(),
        projectId: project.id,
        key: entry.key,
        valueEnc,
        target: entry.target,
        createdAt: new Date(),
      }).onConflictDoUpdate({
        target: [schema.envVars.projectId, schema.envVars.key, schema.envVars.target],
        set: { valueEnc },
      });
    }
  }));

  for (const entry of entries) await audit(userId, "env.set", project.id, { name: entry.key, target: entry.target });
  return entries.map(({ key, target }) => ({ key, target }));
}

/** Replace the complete environment in one checked transaction. */
export async function replaceEnvVars(userId: string, projectId: string, raw: unknown) {
  const entries = envBatchInput.parse(raw);
  const project = await assertOwned(userId, projectId);
  const db = await getDb();
  const removed = await withLockRetry(() => db.transaction(async (tx) => {
    await assertAccountCanWrite(userId, { db: tx });
    await assertCleanupAllowsWork(tx, userId, project.id);
    const existing = await tx
      .select({ key: schema.envVars.key, target: schema.envVars.target, secret: schema.envVars.secret })
      .from(schema.envVars)
      .where(eq(schema.envVars.projectId, project.id));
    const existingByKey = new Map(existing.map((entry) => [entry.key + "\u0000" + entry.target, entry]));
    const desired = new Set(entries.map((entry) => entry.key + "\u0000" + entry.target));
    const removedRows = existing.filter((entry) => !desired.has(entry.key + "\u0000" + entry.target));

    await tx.delete(schema.envVars).where(eq(schema.envVars.projectId, project.id));
    if (entries.length > 0) {
      const createdAt = new Date();
      await tx.insert(schema.envVars).values(entries.map((entry) => {
        const existing = existingByKey.get(entry.key + "\u0000" + entry.target);
        return {
          id: newId(),
          projectId: project.id,
          key: entry.key,
          valueEnc: seal(entry.value, "env:" + project.id + ":" + entry.key + ":" + entry.target),
          target: entry.target,
          ...(existing ? { secret: existing.secret } : {}),
          createdAt,
        };
      }));
    }
    return removedRows;
  }));
  const keys = auditKeyNames([...removed.map(({ key }) => key), ...entries.map(({ key }) => key)]);
  await audit(userId, "env.replace", project.id, {
    count: entries.length,
    deleted: removed.length,
    ...(keys ? { keys } : {}),
  });
  return removed.map(({ key, target }) => ({ key, target }));
}

/** Mark one project variable's value as secret or explicitly readable. A secret one becomes
 *  readable only with a new value, so the stored value is never revealed. */
export async function setEnvVarSecret(
  userId: string,
  projectId: string,
  key: string,
  target: "all" | "production" | "preview",
  secret: boolean,
  value?: string,
) {
  if (value !== undefined) envInput.shape.value.parse(value);
  const project = await getProjectAtLevel(userId, projectId, "edit");
  const db = await getDb();
  const updated = await withLockRetry(() => db.transaction(async (tx) => {
    await assertAccountCanWrite(userId, { db: tx });
    await assertCleanupAllowsWork(tx, userId, project.id);
    const match = and(
      eq(schema.envVars.projectId, project.id),
      eq(schema.envVars.key, key),
      eq(schema.envVars.target, target),
    );
    const current = await tx.select({ secret: schema.envVars.secret }).from(schema.envVars).where(match).get();
    if (!current) throw notFound("Environment variable not found");
    if (current.secret && !secret && value === undefined) {
      throw new HttpError(400, "A secret value cannot be made readable. Send a new value with secret: false to replace it.", "validation");
    }
    const rows = await tx
      .update(schema.envVars)
      .set({ secret, ...(value === undefined ? {} : { valueEnc: seal(value, `env:${project.id}:${key}:${target}`) }) })
      .where(match)
      .returning({ key: schema.envVars.key, target: schema.envVars.target, secret: schema.envVars.secret });
    return rows[0];
  }));
  await audit(userId, "env.secret", project.id, { name: key, target, secret });
  return updated;
}

export async function deleteEnvVar(userId: string, projectId: string, envId: string) {
  const project = await getProjectAtLevel(userId, projectId, "edit");
  const db = await getDb();
  const [removed] = await db.transaction(async (tx) => {
    await assertAccountCanWrite(userId, { db: tx });
    await assertCleanupAllowsWork(tx, userId, project.id);
    return tx.delete(schema.envVars)
      .where(and(eq(schema.envVars.id, envId), eq(schema.envVars.projectId, project.id)))
      .returning({ key: schema.envVars.key, target: schema.envVars.target });
  });
  await audit(userId, "env.delete", project.id, removed ? { name: removed.key, target: removed.target } : undefined);
}

/** Only used by the worker and tests. */
export async function revealEnvVar(projectId: string, key: string, target: "all" | "production" | "preview") {
  const db = await getDb();
  const row = await db
    .select()
    .from(schema.envVars)
    .where(
      and(
        eq(schema.envVars.projectId, projectId),
        eq(schema.envVars.key, key),
        eq(schema.envVars.target, target)
      )
    )
    .get();
  return row ? open(row.valueEnc, `env:${projectId}:${key}:${target}`) : null;
}

// ------------------------------------------------------------ deployments

async function allocatePreviewPort(tx: Tx, serverId: string): Promise<number> {
  const used = await tx
    .select({ port: schema.deployments.port })
    .from(schema.deployments)
    .innerJoin(schema.projects, eq(schema.projects.id, schema.deployments.projectId))
    .where(
      and(
        eq(schema.projects.serverId, serverId),
        eq(schema.deployments.env, "preview"),
        eq(schema.deployments.cleanedUp, false),
        inArray(schema.deployments.state, ["queued", "building", "deploying", "ready"])
      )
    );
  const taken = new Set(used.map((u) => u.port));
  for (let p = PREVIEW_PORT_MIN; p <= PREVIEW_PORT_MAX; p++) {
    if (!taken.has(p)) return p;
  }
  throw new HttpError(409, "No free preview ports on this server.", "limit");
}

export type NewDeployment = {
  env: "production" | "preview";
  source: DeploymentRow["source"];
  branch: string;
  commitSha?: string | null;
  commitMessage?: string | null;
  author?: string | null;
  prNumber?: number | null;
  triggeredBy?: string | null;
  /** Reuse an existing release (rollback). */
  releaseId?: string;
  /** With a reused release, what it was built as. */
  composeService?: string | null;
  /** With a reused release, the ports it was run with. */
  releasePorts?: string | null;
  port?: number;
};

/** Insert a queued deployment and its job in one go. */
/** What a push to another branch of a Compose project or image app answers: there is nothing to build for it. */
export const NO_PREVIEWS_NOTE = "skipped: Compose projects and image apps have no previews, so only the production branch deploys";

/**
 * Compose previews would share the production Compose project (aux services, networks and named volumes are keyed
 * by project name), and an image app has no pull requests and shares that release path.
 */
export const hasPreviews = (project: Pick<ProjectRow, "deploymentMode">) =>
  project.deploymentMode !== "compose" && project.deploymentMode !== "image";

export async function enqueueDeployment(
  project: ProjectRow,
  input: NewDeployment,
  jobType: "deploy" | "rollback" = "deploy"
): Promise<DeploymentRow> {
  // Refuse when the deployment is queued, not after the build has run. Production and rollbacks are unaffected.
  if (jobType === "deploy" && input.env === "preview" && !hasPreviews(project)) {
    throw new HttpError(400, "Pull request previews are not available for Compose projects or image apps. Deploy to production instead.", "validation");
  }
  // Access can be taken away on GitHub after the project was saved, so it is asked again before the token clones.
  // Rollbacks and uploaded archives clone nothing.
  if (jobType === "deploy" && input.source !== "archive" && project.sourceProvider === "github" &&
      project.installationId && project.deploymentMode !== "image") {
    await assertGithubRepo(project.userId, project.installationId, repoFromProject(project) ?? "");
  }
  const db = await getDb();
  const id = newId();
  const enqueue = () => db.transaction(async (tx) => {
    if (input.triggeredBy && input.triggeredBy !== project.userId) {
      throw notFound("Project not found");
    }
    await assertCleanupAllowsWork(tx, project.userId, project.id);
    // A production deployment or rollback starts the service. The owner stopped this app, so only Start does.
    // Read inside the write, so a Stop that landed after the project was loaded still counts.
    if (input.env === "production") await assertAppNotStopped(project.id, tx);
    // Every deployment, rollback and webhook or hook trigger lands here, so the owner's standing is checked inside the write.
    await assertAccountCanWrite(project.userId, { db: tx });
    if (await maintenanceBlocksUser(project.userId, tx)) throw new HttpError(503, "Maintenance is active. New deployments are paused.", "maintenance");
    // A port is what production uses: the worker's listen port, or the web project's port.
    // Previews are web traffic (PRs); a worker preview stays portless and is checked as a process.
    const port = project.workloadKind === "worker"
      ? input.env === "production" ? project.listenPort ?? 0 : 0
      : input.port ??
      (input.env === "production" ? project.port : await allocatePreviewPort(tx, project.serverId));
    await tx.insert(schema.deployments).values({
      id,
      projectId: project.id,
      triggeredBy: input.triggeredBy ?? null,
      env: input.env,
      state: "queued",
      source: input.source,
      branch: input.branch,
      commitSha: input.commitSha ?? null,
      commitMessage: input.commitMessage ?? null,
      prNumber: input.prNumber ?? null,
      author: input.author ?? null,
      port,
      listenPort: port === 0 ? null : port,
      releaseId: input.releaseId ?? newId(),
      composeService: input.composeService ?? null,
      releasePorts: input.releasePorts ?? null,
      createdAt: new Date(),
    });
    await tx.insert(schema.jobs).values({
      id: newId(),
      type: jobType,
      deploymentId: id,
      projectId: project.id,
      state: "queued",
      createdAt: new Date(),
    });
  });
  // SQLite can reject a concurrent write transaction immediately; retry only lock contention.
  await withLockRetry(enqueue);
  return (await db.select().from(schema.deployments).where(eq(schema.deployments.id, id)).get())!;
}

/** Deploy a branch by hand (the "Deploy" button). */
export async function deployBranch(
  userId: string,
  projectId: string,
  branchName?: string
) {
  const project = await getDevelopableProject(userId, projectId);
  // An image app has no branches: whatever is named, it deploys its image to production.
  const b = project.deploymentMode === "image" ? project.productionBranch : branchName ?? project.productionBranch;
  return enqueueDeployment(project, {
    env: b === project.productionBranch ? "production" : "preview",
    source: "manual",
    branch: b,
    triggeredBy: userId,
  });
}

/** Who asked for an action: the API token that made it, when one did. */
export type ActionVia = { tokenId?: string };

/** The audit detail for an API call, so the log shows which token did it. */
function viaMeta(via: ActionVia): Record<string, string> {
  return via.tokenId ? { via: "api", token: via.tokenId } : {};
}

/** Build the same commit again. */
export async function redeploy(userId: string, deploymentId: string, via: ActionVia = {}) {
  const { project, dep } = await ownedDeployment(userId, deploymentId);
  await audit(userId, "deploy.redeploy", project.id, { deploymentId: dep.id, branch: dep.branch, ...viaMeta(via) });
  return enqueueDeployment(project, {
    env: dep.env,
    source: "redeploy",
    branch: dep.branch,
    commitSha: dep.commitSha,
    commitMessage: dep.commitMessage,
    author: dep.author,
    // Without this a redeployed preview outlives its pull request: closing the PR finds previews by number.
    prNumber: dep.prNumber,
    triggeredBy: userId,
  });
}

/** Point production back at an earlier release that is still on the server. */
export async function rollback(userId: string, deploymentId: string, via: ActionVia = {}) {
  const { project, dep } = await ownedDeployment(userId, deploymentId);
  if (dep.env !== "production") {
    throw new HttpError(400, "Only production deployments can be rolled back to.", "validation");
  }
  if (dep.state !== "ready") {
    throw new HttpError(400, "That deployment never finished, so there is nothing to roll back to.", "validation");
  }
  if (dep.cleanedUp) {
    throw new HttpError(409, "That release was removed from your server to save space.", "gone");
  }
  // The live release can be applied again only when a later attempt may have left the server different.
  if (dep.isCurrent && !(await projectsThatMayHaveDiverged([dep])).has(project.id)) {
    throw new HttpError(409, "That deployment is already live.", "conflict");
  }
  await audit(userId, "deploy.rollback", project.id, {
    deploymentId: dep.id,
    sha: dep.commitSha?.slice(0, 7) ?? null,
    ...viaMeta(via),
  });
  return enqueueDeployment(
    project,
    {
      env: "production",
      source: "rollback",
      branch: dep.branch,
      commitSha: dep.commitSha,
      commitMessage: dep.commitMessage,
      author: dep.author,
      triggeredBy: userId,
      releaseId: dep.releaseId,
      composeService: dep.composeService,
      releasePorts: dep.releasePorts,
      port: project.port,
    },
    "rollback"
  );
}

export async function cancelDeployment(userId: string, deploymentId: string, via: ActionVia = {}) {
  const { project, dep } = await ownedDeployment(userId, deploymentId);
  const db = await getDb();
  // This conditional write races atomically with the worker's activation CAS.
  // Exactly one side wins: a cancel before activation, or the activation lock.
  const canceled = await db
    .update(schema.deployments)
    .set({ state: "canceled", finishedAt: new Date(), error: "Canceled" })
    .where(
      and(
        eq(schema.deployments.id, dep.id),
        inArray(schema.deployments.state, ["queued", "building", "deploying"]),
        isNull(schema.deployments.activationStartedAt)
      )
    )
    .returning({ id: schema.deployments.id });
  if (canceled.length === 0) {
    throw new HttpError(409, "Activation has started or this deployment is already finished.", "conflict");
  }
  await db
    .update(schema.jobs)
    .set({ state: "failed", error: "Canceled" })
    .where(and(eq(schema.jobs.deploymentId, dep.id), eq(schema.jobs.state, "queued")));
  await audit(userId, "deploy.cancel", project.id, { deploymentId: dep.id, branch: dep.branch, ...viaMeta(via) });
}

export async function ownedDeployment(userId: string, deploymentId: string, level: ProjectLevel = "edit") {
  const db = await getDb();
  const dep = await db
    .select()
    .from(schema.deployments)
    .where(eq(schema.deployments.id, deploymentId))
    .get();
  if (!dep) throw notFound("Deployment not found");
  const project = await getProjectAtLevel(userId, dep.projectId, level);
  return { dep, project };
}

/** Read access to one deployment: any role that can view the project. Actions use ownedDeployment (edit). */
export function readableDeployment(userId: string, deploymentId: string) {
  return ownedDeployment(userId, deploymentId, "view");
}


export async function listDeployments(userId: string, projectId?: string, limit = 50) {
  return (await listDeploymentsPage(userId, { projectId, limit })).rows;
}

/**
 * One page of deployments, newest first, with a `nextCursor` for the page
 * after it (null on the last page). A cursor that is not valid is a 400.
 */
export async function listDeploymentsPage(
  userId: string,
  options: { projectId?: string; limit?: number; cursor?: string | null; filter?: DeploymentFilter } = {}
) {
  const { rows, nextCursor } = await selectDeploymentPage(userId, {
    projectId: options.projectId,
    cursor: options.cursor,
    filter: options.filter,
    limit: options.limit === undefined ? 50 : pageLimit(options.limit),
  });
  return {
    rows: rows.map(({ d, p }) => ({ deployment: d, projectName: p.name, projectSlug: p.slug })),
    nextCursor,
  };
}

export async function deploymentLogs(userId: string, deploymentId: string, afterId = 0, limit = 1000) {
  await readableDeployment(userId, deploymentId);
  const db = await getDb();
  return db
    .select()
    .from(schema.deploymentLogs)
    .where(
      and(
        eq(schema.deploymentLogs.deploymentId, deploymentId),
        sql`${schema.deploymentLogs.id} > ${afterId}`
      )
    )
    .orderBy(schema.deploymentLogs.id)
    .limit(limit);
}

/** Refused while deletion protection is on. Checked before a project is moved to the trash or removed. */
export function assertDeletable(project: Pick<ProjectRow, "deletionProtected">) {
  if (project.deletionProtected) {
    throw new HttpError(
      409,
      "Deletion protection is on for this app. Turn it off in the app's settings, then delete it.",
      "deletion_protected"
    );
  }
}

/** Refuses while a deployment or a stop is still running for the project. Runs inside the caller's transaction. */
export async function assertProjectIdle(tx: Pick<Db, "select">, projectId: string) {
  const activeJob = await tx
    .select({ id: schema.jobs.id })
    .from(schema.jobs)
    .innerJoin(schema.deployments, eq(schema.jobs.deploymentId, schema.deployments.id))
    .where(and(eq(schema.deployments.projectId, projectId), eq(schema.jobs.state, "running")))
    .get();
  if (activeJob) {
    throw new HttpError(409, "A deployment is still stopping for this project. Wait for it to finish, then delete the project.", "conflict");
  }
  // The worker would keep writing a service and folders for a project that no longer exists.
  const running = await tx
    .select({ id: schema.deployments.id })
    .from(schema.deployments)
    .where(
      and(
        eq(schema.deployments.projectId, projectId),
        inArray(schema.deployments.state, ["queued", "building", "deploying"])
      )
    )
    .get();
  if (running) {
    throw new HttpError(
      409,
      "A deployment is still running for this project. Cancel it or wait for it to finish, then delete the project.",
      "conflict"
    );
  }
}

// ------------------------------------------------------------ clone settings

/** A project's own build and run settings (the allow-listed fields only). */
export async function getBuildSettings(userId: string, projectId: string): Promise<CloneSettings> {
  return pickCloneSettings(await assertOwned(userId, projectId));
}

/** Other projects on the same server that settings can be copied from. */
export async function listCloneSources(userId: string, projectId: string) {
  const project = await assertOwned(userId, projectId);
  const db = await getDb();
  const rows = await db
    .select({ id: schema.projects.id, name: schema.projects.name, runtime: schema.projects.runtime })
    .from(schema.projects)
    .where(and(eq(schema.projects.userId, userId), eq(schema.projects.serverId, project.serverId)))
    .orderBy(schema.projects.name);
  return rows.filter((r) => r.id !== project.id);
}

/** Return another project's build settings for review; the caller must save through the normal update path. */
export async function getCloneSettings(
  userId: string,
  projectId: string,
  sourceId: string
): Promise<CloneSettings> {
  const project = await assertOwned(userId, projectId);
  const source = await assertOwned(userId, sourceId);
  if (source.id === project.id) {
    throw new HttpError(400, "Pick a different project to copy from.", "validation");
  }
  if (source.serverId !== project.serverId) {
    throw new HttpError(400, "You can only copy from a project on the same server.", "validation");
  }
  return pickCloneSettings(source);
}
