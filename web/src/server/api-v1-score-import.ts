import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { tagAudit } from "@/server/api-v1-audit";
import { apiCreateProject } from "@/server/api-v1-more";
import { endpoint, serverIdInput, type Endpoint } from "@/server/api-v1-kit";
import { projectSchema } from "@/server/api-v1-models";
import { createProjectInput, setEnvVar } from "@/server/projects";
import { HttpError } from "@/server/http";
import { ScoreImportError, translateScoreYaml } from "@/server/score-import";

const MAX_SCORE_CHARS = 64 * 1024;
const MAX_IMPORT_BODY_BYTES = 256 * 1024;
const EGG_PORT_MIN = 1_024;
const EGG_PORT_MAX = 65_535;
const EGG_PREVIEW_PORT_MIN = 20_000;
const EGG_PREVIEW_PORT_MAX = 29_999;
const DEFAULT_COMPOSE_FILE = "compose.egg-score.yaml";

const eggListenPort = z
  .number()
  .int()
  .min(EGG_PORT_MIN)
  .max(EGG_PORT_MAX)
  .refine((port) => port < EGG_PREVIEW_PORT_MIN || port > EGG_PREVIEW_PORT_MAX, "Egg preview ports cannot be used for a project.")
  .describe("Egg's host listen port. This is separate from the Score container port and is required for web workloads.");

const create = createProjectInput.shape;
const scoreImportBody = {
  scoreYaml: z.string().min(1).max(MAX_SCORE_CHARS).describe("The UTF-8 Score v1b1 YAML content to import."),
  serverId: serverIdInput.describe("The Egg server that will host the imported project."),
  repoUrl: z.string().trim().min(1).max(300).describe("Public GitHub repository Egg will clone for the project."),
  port: eggListenPort.optional(),
  slug: create.slug.describe("Optional Egg project slug. Defaults from metadata.name."),
  productionBranch: create.productionBranch.removeDefault().optional().describe("Branch Egg will deploy. Defaults to main."),
  rootDir: create.rootDir.removeDefault().optional().describe("Repository folder to deploy. Defaults to the repository root."),
  runtime: create.runtime.optional().default("node").describe("Egg's required project metadata runtime. Compose deploys the prebuilt image and does not run this runtime's build preset."),
  composeFilePath: z.string().trim().min(1).max(200).optional().describe("Repository path for the generated Compose YAML. Defaults to compose.egg-score.yaml."),
};

const importResponse = z.object({
  project: projectSchema,
  composeFilePath: z.string().describe("Save the returned Compose YAML at this repository-relative path before deploying."),
  composeYaml: z.string().describe("Egg-compatible Compose YAML. Primary project environment values are stored separately and are not included here."),
  imported: z.object({
    primaryService: z.string(),
    primaryPort: z.number().int().nullable().describe("The Score container port Egg will map. Null for a background worker."),
    listenPort: z.number().int().nullable().describe("The Egg host port, derived from service.ports.port or supplied when Score only declares an internal container port."),
    environmentKeys: z.array(z.string()).describe("Names of imported project variables. Values are never returned."),
  }),
});

export async function apiImportScore(p: Principal, input: z.output<z.ZodObject<typeof scoreImportBody>>) {
  requireScope(p, "projects:write");

  let translated;
  try {
    translated = translateScoreYaml(input.scoreYaml);
  } catch (error) {
    if (error instanceof ScoreImportError) throw new HttpError(400, error.errors.join("; "), "validation");
    throw error;
  }

  let listenPort = translated.settings.listenPort;
  if (listenPort !== null && input.port !== undefined && input.port !== listenPort) {
    throw new HttpError(400, "port must match service.ports.port when Score declares a public service port.", "validation");
  }
  if (listenPort === null && translated.settings.primaryPort !== null && input.port === undefined) {
    throw new HttpError(400, "port is required when Score declares only an internal container port; provide Egg's host listen port.", "validation");
  }
  if (listenPort === null && translated.settings.primaryPort !== null && input.port !== undefined) {
    listenPort = input.port;
  }
  if (translated.settings.primaryPort === null && input.port !== undefined) {
    throw new HttpError(400, "port is only used for a Score workload with one primary port; omit it for a worker.", "validation");
  }

  const composeFilePath = input.composeFilePath ?? DEFAULT_COMPOSE_FILE;
  const projectInput = {
    serverId: input.serverId,
    name: translated.settings.name,
    ...(input.slug === undefined ? {} : { slug: input.slug }),
    repoUrl: input.repoUrl,
    ...(input.productionBranch === undefined ? {} : { productionBranch: input.productionBranch }),
    ...(input.rootDir === undefined ? {} : { rootDir: input.rootDir }),
    runtime: input.runtime,
    workloadKind: translated.settings.workloadKind,
    deploymentMode: "compose" as const,
    composeFilePath,
    composeService: translated.settings.primaryService,
    containerPort: translated.settings.primaryPort,
    ...(listenPort === null ? {} : { port: listenPort }),
    autoDeploy: false,
  };

  // Use Egg's existing creation service, including its owner, server, slug,
  // listen-port, cleanup, and audit checks.
  // `scoreFile` makes every later deploy re-check score.yaml at its commit (deploy/score-file.ts).
  const created = await apiCreateProject(p, projectInput as Parameters<typeof apiCreateProject>[1], { scoreFile: true });

  // The main Score container's values live in Egg's encrypted project env store,
  // never in the generated file or the API response.
  for (const [key, value] of Object.entries(translated.settings.env)) {
    await tagAudit(p, "env.set", () => setEnvVar(p.userId, created.project.id, { key, value, target: "all" }));
  }

  return {
    project: created.project,
    composeFilePath,
    composeYaml: translated.composeYaml,
    imported: {
      primaryService: translated.settings.primaryService,
      primaryPort: translated.settings.primaryPort,
      listenPort,
      environmentKeys: Object.keys(translated.settings.env).sort(),
    },
  };
}

export const SCORE_IMPORT_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "import_score_project",
    method: "POST",
    path: "/projects/import-score",
    scope: "projects:write",
    bucket: "write",
    status: 201,
    tag: "Projects",
    summary: "Import a Score workload",
    description:
      "Translate a Score v1b1 document into Egg's validated Compose subset and create a Compose project through the normal project-creation flow. Egg imports one primary prebuilt-image workload plus private auxiliary Compose services; it stores primary variables in Egg's encrypted environment store. A single Score service port maps to Egg's host listen port and targetPort maps to the primary container port. The endpoint cannot edit the source repository: save the returned Compose YAML at composeFilePath and push it before calling deploy_branch. Database resources and references, local image builds, primary command/args overrides, auxiliary environment values, UDP or multiple primary ports, custom hosts, routes, domains, and replica annotations are rejected because Egg has no matching resource or routing behavior.",
    body: scoreImportBody,
    response: importResponse,
    errors: [400, 403, 404, 409, 413],
    maxBodyBytes: MAX_IMPORT_BODY_BYTES,
    run: (p, i) => apiImportScore(p, i),
  }),
];
