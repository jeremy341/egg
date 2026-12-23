import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { tagAudit } from "@/server/api-v1-audit";
import { endpoint, NOT_FOUND_NOTE, projectIdInput, type Endpoint } from "@/server/api-v1-kit";
import { getProjectForUser, updateProject } from "@/server/projects";

const autoDeploySchema = z.object({
  projectId: z.string(),
  autoDeploy: z.boolean().describe("True when a push to the watched branch deploys the project automatically."),
  repo: z.string().nullable().describe("Watched repository as owner/name, or null when no repository is linked."),
  branch: z.string().describe("Branch whose pushes deploy the project."),
});

const changedSchema = z.object({
  projectId: z.string(),
  autoDeploy: z.boolean().describe("The switch after this call."),
});

/** Read the switch and the push source it applies to, without touching either. */
export async function apiGetAutoDeployStatus(p: Principal, projectId: string) {
  requireScope(p, "projects:read");
  const project = await getProjectForUser(p.userId, projectId);
  return {
    projectId: project.id,
    autoDeploy: project.autoDeploy,
    repo: project.repoFullName,
    branch: project.productionBranch,
  };
}

/** Use the dashboard service so source validation and audit behavior stay consistent. */
async function setAutoDeploy(p: Principal, projectId: string, autoDeploy: boolean) {
  requireScope(p, "projects:write");
  // Ownership first: someone else's project is a 404 whatever was sent.
  await getProjectForUser(p.userId, projectId);
  const project = await tagAudit(p, "project.update", () => updateProject(p.userId, projectId, { autoDeploy }), {
    fields: "autoDeploy",
  });
  return { projectId: project.id, autoDeploy: project.autoDeploy };
}

export async function apiEnableAutoDeploy(p: Principal, projectId: string) {
  return setAutoDeploy(p, projectId, true);
}

export async function apiDisableAutoDeploy(p: Principal, projectId: string) {
  return setAutoDeploy(p, projectId, false);
}

const projectId = projectIdInput;

export const AUTODEPLOY_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "get_auto_deploy_status",
    method: "GET",
    path: "/projects/{projectId}/auto-deploy",
    scope: "projects:read",
    bucket: "read",
    tag: "Projects",
    summary: "Read the auto-deploy switch",
    description: `Read whether pushes auto-deploy this project, its watched repository and branch. This reports settings only; it does not check the provider connection or start a deployment. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId },
    response: autoDeploySchema,
    errors: [400, 404],
    run: (p, i) => apiGetAutoDeployStatus(p, i.projectId),
  }),
  endpoint({
    id: "enable_auto_deploy",
    method: "PUT",
    path: "/projects/{projectId}/auto-deploy",
    scope: "projects:write",
    bucket: "write",
    tag: "Projects",
    summary: "Turn on auto-deploy",
    description: `Deploy pushes to the production branch automatically, using the dashboard's Auto deploy setting. Requires projects:write and a GitHub link or provider webhook; returns 400 for image projects or a missing source. Does not queue a deployment, and repeating while enabled is a no-op. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId },
    response: changedSchema,
    errors: [400, 404],
    run: (p, i) => apiEnableAutoDeploy(p, i.projectId),
  }),
  endpoint({
    id: "disable_auto_deploy",
    method: "DELETE",
    path: "/projects/{projectId}/auto-deploy",
    scope: "projects:write",
    bucket: "write",
    tag: "Projects",
    summary: "Turn off auto-deploy",
    description: `Stop automatic deploys on pushes; manual deploys and hooks still work. Does not cancel a running deployment. Requires projects:write and takes effect on the next push; repeating while off is a no-op. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId },
    response: changedSchema,
    errors: [400, 404],
    run: (p, i) => apiDisableAutoDeploy(p, i.projectId),
  }),
];
