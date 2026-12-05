import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config } from "@/server/config";
import { packArchiveWithHash, type BuildResult, type LogFn } from "@/server/deploy/build";

export const PREBUILT_COMPOSE_FILE_PATH = "compose.yaml";
export const PREBUILT_COMPOSE_SERVICE = "app";

const COMPOSE_SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** Render the one-service Compose input used to deploy a registry image. */
export function generatePrebuiltCompose(
  image: string,
  containerPort: number | null,
  service = PREBUILT_COMPOSE_SERVICE
): string {
  if (!COMPOSE_SERVICE_NAME.test(service)) throw new Error("The prebuilt Compose service name is invalid.");
  const lines = [
    "services:",
    `  ${JSON.stringify(service)}:`,
    `    image: ${JSON.stringify(image)}`,
    "    restart: unless-stopped",
    "    pull_policy: missing",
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
  const compose = generatePrebuiltCompose(input.image, input.containerPort, input.composeService);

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
