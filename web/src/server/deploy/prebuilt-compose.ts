import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config } from "@/server/config";
import { packArchiveWithHash, type BuildResult, type LogFn } from "@/server/deploy/build";
import type { PullPolicy, projects } from "@/server/db/schema";

type ProjectRow = typeof projects.$inferSelect;

export const PREBUILT_COMPOSE_FILE_PATH = "compose.yaml";
export const PREBUILT_COMPOSE_SERVICE = "app";

const COMPOSE_SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** Compose's own name for each pull policy. "cached" never pulls, so a missing image fails the deploy. */
const COMPOSE_PULL_POLICY: Record<PullPolicy, string> = { auto: "missing", always: "always", cached: "never" };

type ImageProject = Pick<ProjectRow, "deploymentMode" | "prebuiltImage" | "imageRef">;

/**
 * The registry image a project runs as-is, or null when it builds from source. An image app
 * ("Run a container image") and a Compose project with a prebuilt image both deploy through the
 * same generated one-service Compose file, so they share the Compose release path.
 */
export function registryImageOf(project: ImageProject): string | null {
  if (project.deploymentMode === "image") return project.imageRef;
  return project.deploymentMode === "compose" ? project.prebuiltImage : null;
}

/** Whether a deploy uses the Compose release path: a Compose project, or an image app. */
export function deploysThroughCompose(project: Pick<ProjectRow, "deploymentMode">): boolean {
  return project.deploymentMode === "compose" || project.deploymentMode === "image";
}

/** Render the one-service Compose input used to deploy a registry image. */
export function generatePrebuiltCompose(
  image: string,
  containerPort: number | null,
  service = PREBUILT_COMPOSE_SERVICE,
  pullPolicy: PullPolicy = "auto"
): string {
  if (!COMPOSE_SERVICE_NAME.test(service)) throw new Error("The prebuilt Compose service name is invalid.");
  const lines = [
    "services:",
    `  ${JSON.stringify(service)}:`,
    `    image: ${JSON.stringify(image)}`,
    "    restart: unless-stopped",
    `    pull_policy: ${COMPOSE_PULL_POLICY[pullPolicy]}`,
  ];
  if (containerPort !== null) {
    // Egg publishes the project's host port itself. `expose` preserves the image's
    // container-side port without adding a competing Compose host-port mapping.
    lines.push("    expose:", `      - ${JSON.stringify(String(containerPort))}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Package a generated Compose file as the same source artifact used by repo-backed Compose projects. */
export async function buildPrebuiltComposeArtifact(input: {
  deploymentId: string;
  image: string;
  composeFilePath: string;
  composeService: string;
  containerPort: number | null;
  pullPolicy?: PullPolicy;
  log: LogFn;
}): Promise<BuildResult> {
  const workDir = path.resolve(config().DEPLOY_WORK_DIR, input.deploymentId);
  const srcDir = path.join(workDir, "src");
  const composeFilePath = input.composeFilePath.replace(/\\/g, "/");
  const pathParts = composeFilePath.split("/").filter((part) => part !== "" && part !== ".");
  if (
    !pathParts.length ||
    path.isAbsolute(composeFilePath) ||
    /^[a-zA-Z]:/.test(composeFilePath) ||
    composeFilePath.startsWith("/") ||
    pathParts.includes("..")
  ) {
    throw new Error("The prebuilt Compose file path must stay inside its generated source folder.");
  }
  const composePath = path.resolve(srcDir, ...pathParts);
  const relativePath = path.relative(srcDir, composePath);
  if (!relativePath || relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
    throw new Error("The prebuilt Compose file path must stay inside its generated source folder.");
  }
  const compose = generatePrebuiltCompose(input.image, input.containerPort, input.composeService, input.pullPolicy);

  rmSync(workDir, { recursive: true, force: true });
  try {
    mkdirSync(path.dirname(composePath), { recursive: true });
    writeFileSync(composePath, compose, { mode: 0o600 });
    const archivePath = path.join(workDir, "source.tar.gz");
    const packed = await packArchiveWithHash(srcDir, archivePath, false, "Generated Compose config", input.log);
    return {
      archivePath,
      sha256: packed.sha256,
      sizeBytes: packed.sizeBytes,
      // This artifact has no Git commit. runDeployJob stores no SHA and records
      // the selected image in the deployment message instead.
      commit: { sha: "", message: "", author: "" },
      spec: { buildInstall: null, buildCommand: null, remoteInstall: null, archiveRoot: ".", excludeNodeModules: false },
      files: { lockfile: null, hasPackageJson: false, hasBuildScript: false, hasRequirements: false },
      workDir,
    };
  } catch (error) {
    rmSync(workDir, { recursive: true, force: true });
    throw error;
  }
}
