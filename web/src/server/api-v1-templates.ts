import { randomBytes } from "node:crypto";
import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { apiCreateProject } from "@/server/api-v1-more";
import { endpoint, serverIdInput, type Endpoint } from "@/server/api-v1-kit";
import { projectSchema } from "@/server/api-v1-models";
import { createProjectInput } from "@/server/projects";
import { HttpError } from "@/server/http";
import { slugify } from "@/server/deploy/layout";
import { APP_TEMPLATES, appTemplateCatalogSchema, appTemplateSlugSchema, getAppTemplate } from "@/server/templates";

const project = createProjectInput.shape;

const createFromTemplateBody = {
  template: appTemplateSlugSchema.describe("Catalog slug of the starter to use."),
  serverId: serverIdInput.describe("The server that will host the project."),
  slug: project.slug.describe("Optional project slug; a short random suffix is added if it already exists on the server."),
  name: project.name.optional().describe("Optional display name. Defaults to the template name."),
  port: project.port.describe("Optional listener port override. Defaults to the template's suggested port."),
};

type CreateFromTemplateInput = {
  template: string;
  serverId: string;
  slug?: string;
  name?: string;
  port?: number;
};

/** Map catalog fields to the same validated project input used by normal creation. */
export function buildTemplateProjectInput(input: CreateFromTemplateInput): Parameters<typeof apiCreateProject>[1] {
  const template = getAppTemplate(input.template);
  if (!template) throw new HttpError(404, "Project template not found.", "not_found");

  return {
    serverId: input.serverId,
    name: input.name ?? template.name,
    ...(input.slug ? { slug: input.slug } : {}),
    repoUrl: template.repoUrl,
    productionBranch: template.branch,
    rootDir: template.rootDir,
    runtime: template.runtime,
    workloadKind: template.workloadKind,
    deploymentMode: "native",
    autoDeploy: false,
    installCommand: template.installCommand,
    buildCommand: template.buildCommand,
    startCommand: template.startCommand,
    ...(template.outputDir ? { outputDir: template.outputDir } : {}),
    port: input.port ?? template.port,
    healthPath: template.healthPath,
  };
}

function appendRandomSlugSuffix(base: string): string {
  const suffix = randomBytes(3).toString("hex");
  const prefix = base.slice(0, 40 - suffix.length - 1).replace(/-+$/g, "") || "project";
  return `${prefix}-${suffix}`;
}

function isSlugConflict(error: unknown): error is HttpError {
  return error instanceof HttpError && error.status === 409 && /project called/i.test(error.message);
}

export async function apiCreateProjectFromTemplate(p: Principal, input: CreateFromTemplateInput) {
  requireScope(p, "projects:write");
  const projectInput = buildTemplateProjectInput(input);
  const baseSlug = projectInput.slug ?? slugify(projectInput.name);
  let candidate = projectInput;

  // createProject remains the authority for uniqueness and concurrent races;
  // only its slug conflicts get a fresh suffix, while port conflicts surface.
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await apiCreateProject(p, candidate);
    } catch (error) {
      if (!isSlugConflict(error) || attempt === 3) throw error;
      candidate = { ...projectInput, slug: appendRandomSlugSuffix(baseSlug) };
    }
  }

  throw new Error("Project template creation ran out of slug attempts.");
}

export async function apiListProjectTemplates(p: Principal) {
  requireScope(p, "projects:read");
  return { templates: APP_TEMPLATES };
}

const templateListResponse = z.object({ templates: appTemplateCatalogSchema });

export const TEMPLATE_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "list_project_templates",
    method: "GET",
    path: "/templates",
    scope: "projects:read",
    bucket: "read",
    tag: "Projects",
    summary: "List project templates",
    description: "Return the curated public starter catalog without reading project, server, or user records.",
    response: templateListResponse,
    run: (p) => apiListProjectTemplates(p),
  }),
  endpoint({
    id: "create_project_from_template",
    method: "POST",
    path: "/projects/from-template",
    scope: "projects:write",
    bucket: "write",
    status: 201,
    tag: "Projects",
    summary: "Create a project from a template",
    description:
      "Create one native project from a curated public GitHub starter on the selected server. This creates no database resources and does not deploy; use deploy_branch after reviewing the project.",
    body: createFromTemplateBody,
    response: z.object({ project: projectSchema }),
    errors: [400, 403, 404, 409],
    run: (p, input) => apiCreateProjectFromTemplate(p, input),
  }),
];
