import { lstat, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { BuildError, resolveInside } from "@/server/deploy/build";
import { ScoreImportError, translateScoreYaml, type ScoreImportResult } from "@/server/score-import";

/** The Score file a Score-created project reads from its deployed commit, in the project's root folder. */
export const SCORE_FILE_NAME = "score.yaml";
const MAX_SCORE_FILE_BYTES = 64 * 1024;

/** The stored facts of a Score-created project that the file must still match. */
export type ScoreManagedProject = {
  composeService: string | null;
  containerPort: number | null;
  port: number;
  workloadKind: string;
};

/**
 * Why a deploy of a Score-created project must stop, as sentences for the deployment log. Empty when the file still
 * describes the project.
 *
 * Egg reads only the variable names from the file and checks that each one is set for this deployment. It never
 * writes a value from the file anywhere, never logs one and never changes the project from it: a file that asks for
 * anything Egg would not already run fails the deploy instead. Production and preview deploys get the same rules, so
 * a preview never accepts a file that production would refuse.
 */
export function scoreFileProblems(
  source: string,
  project: ScoreManagedProject,
  envKeys: ReadonlySet<string>,
): string[] {
  let translated: ScoreImportResult;
  try {
    translated = translateScoreYaml(source);
  } catch (error) {
    // Translator messages name paths and keys only, never values.
    if (!(error instanceof ScoreImportError) || error.errors.length === 0) return ["score.yaml is not a valid Score file."];
    return error.errors.map((detail) => `score.yaml ${detail}.`);
  }
  const { settings } = translated;
  const problems: string[] = [];
  if (project.composeService !== null && settings.primaryService !== project.composeService) {
    problems.push(`score.yaml names the service "${settings.primaryService}", but this project runs "${project.composeService}".`);
  }
  if (settings.workloadKind !== project.workloadKind) {
    problems.push(`score.yaml declares a ${settings.workloadKind}, but this project is a ${project.workloadKind}.`);
  }
  if (settings.primaryPort !== project.containerPort) {
    problems.push(`score.yaml sets the container port to ${settings.primaryPort ?? "none"}, but this project uses ${project.containerPort ?? "none"}.`);
  }
  if (settings.listenPort !== null && settings.listenPort !== project.port) {
    problems.push(`score.yaml sets the public port to ${settings.listenPort}, but this project listens on ${project.port}.`);
  }
  for (const key of Object.keys(settings.env)) {
    if (!envKeys.has(key)) {
      problems.push(`score.yaml declares the variable ${key}, which is not set for this deployment. Set it in Egg; its value is never read from score.yaml.`);
    }
  }
  return problems;
}

/**
 * Read score.yaml from a checkout and return the problems. `srcDir` is the checkout's source folder, and `rootDir` the
 * project's root folder inside it. A symbolic link, a missing file or an oversized file is a problem, never a skip.
 */
export async function scoreFileProblemsInCheckout(
  srcDir: string,
  rootDir: string,
  project: ScoreManagedProject,
  envKeys: ReadonlySet<string>,
): Promise<string[]> {
  const where = rootDir === "." || rootDir === "" ? "the repository root" : rootDir;
  let file: string;
  try {
    file = resolveInside(path.join(srcDir, rootDir), SCORE_FILE_NAME);
  } catch (error) {
    if (error instanceof BuildError) return [`score.yaml cannot be read from ${where}: ${error.message}`];
    throw error;
  }
  if (!existsSync(file)) return [`score.yaml is missing from ${where} at the deployed commit.`];
  const info = await lstat(file);
  if (info.isSymbolicLink() || !info.isFile()) return [`score.yaml in ${where} must be a regular file.`];
  if (info.size > MAX_SCORE_FILE_BYTES) return [`score.yaml is larger than ${MAX_SCORE_FILE_BYTES / 1024} KB.`];
  return scoreFileProblems(await readFile(file, "utf8"), project, envKeys);
}
