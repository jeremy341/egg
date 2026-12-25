import { z } from "zod";
import { endpoint, projectIdInput, type Endpoint } from "@/server/api-v1-kit";
import { planImport } from "@/server/adoption-import";
import { findRunningApp, importPlanStatus } from "@/server/import-setup";
import { HttpError, zodToHttp } from "@/server/http";
import { SshError } from "@/server/ssh/connection";

export const PROJECT_IMPORT_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "find_running_app",
    method: "GET",
    path: "/projects/{projectId}/adoption",
    scope: "projects:read",
    bucket: "ssh",
    tag: "Projects",
    summary: "Find a running app for import",
    description: "Find systemd services already running the project's GitHub checkout on its container. Use the returned unit to prepare an import.",
    pathParams: { projectId: projectIdInput },
    response: z.object({ app: z.object({
      services: z.array(z.object({ unit: z.string(), running: z.boolean(), folder: z.string() })),
      portInUse: z.boolean().nullable(),
    }) }),
    errors: [400, 404, 409, 502, 504],
    run: async (p, { projectId }) => ({ app: await findRunningApp(p.userId, projectId) }),
  }),
  endpoint({
    id: "plan_app_import",
    method: "POST",
    path: "/projects/{projectId}/adoption",
    scope: "projects:write",
    bucket: "ssh",
    status: 201,
    tag: "Projects",
    summary: "Prepare an import of a running app",
    description: "Verify the existing service and a healthy preview on a separate port, then save an import plan. The preview must match the checkout commit. Confirming the cutover requires a fresh sign-in in the Egg dashboard.",
    pathParams: { projectId: projectIdInput },
    body: {
      unit: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}\.service$/).describe("The original systemd service unit, from find_running_app."),
      candidateId: z.string().uuid().describe("The id of a ready preview deployment, from list_deployments."),
    },
    response: z.object({ plan: z.object({
      id: z.string(), expiresAt: z.string(), unit: z.string(), workDir: z.string(), commit: z.string(), port: z.number(),
      candidateId: z.string(), originalServiceDisabledOnSuccess: z.boolean(), persistentData: z.string(),
    }) }),
    errors: [400, 404, 409, 502, 504],
    run: async (p, { projectId, ...input }) => {
      try {
        return { plan: await planImport(p.userId, projectId, input) };
      } catch (error) {
        if (error instanceof z.ZodError) throw zodToHttp(error);
        if (error instanceof SshError) {
          throw new HttpError(error.kind === "timeout" ? 504 : 502, error.message, "upstream");
        }
        throw error;
      }
    },
  }),
  endpoint({
    id: "get_app_import_status",
    method: "GET",
    path: "/projects/{projectId}/adoption/{planId}",
    scope: "projects:read",
    bucket: "read",
    tag: "Projects",
    summary: "Get the status of an app import plan",
    description: "Read the current state, error and expiration of an import plan created for this project.",
    pathParams: { projectId: projectIdInput, planId: z.string().uuid() },
    response: z.object({ plan: z.object({ state: z.string(), error: z.string().nullable(), expiresAt: z.string() }) }),
    errors: [400, 404],
    run: async (p, { projectId, planId }) => ({ plan: await importPlanStatus(p.userId, projectId, planId) }),
  }),
];
