import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { acceptArchiveUpload } from "@/server/builds/archives";
import { endpoint, projectIdInput, type Endpoint } from "@/server/api-v1-kit";

/** Public result from accepting one local-folder deployment. */
export const archiveDeploymentSchema = z.object({
  deploymentId: z.string(),
});

export type PublicArchiveDeployment = z.infer<typeof archiveDeploymentSchema>;

/** Accept a raw gzip request body and queue its archive as a production deployment. */
export async function apiDeployArchive(
  p: Principal,
  projectId: string,
  body: ReadableStream<Uint8Array> | null,
  contentLength: number | null
): Promise<PublicArchiveDeployment> {
  requireScope(p, "projects:write");
  return acceptArchiveUpload({
    userId: p.userId,
    projectId,
    body,
    contentLength,
  });
}

/**
 * The body is a raw .tar.gz stream, which the JSON endpoint registry cannot
 * describe. The dedicated HTTP route streams it directly to apiDeployArchive.
 */
export const DEPLOY_ARCHIVE_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "deploy_project_archive",
    method: "POST",
    path: "/projects/{projectId}/deploy-archive",
    scope: "projects:write",
    bucket: "write",
    status: 201,
    tag: "Projects",
    summary: "Deploy a project archive",
    description:
      "Deploy a local project folder without Git by sending its gzipped tar archive as the raw request body (application/gzip), up to 64 MiB. The response contains the new deploymentId. This route accepts a binary body, so use the dedicated HTTP route rather than a JSON request.",
    pathParams: { projectId: projectIdInput },
    response: archiveDeploymentSchema,
    errors: [400, 404, 409, 413],
    run: (p, input) => apiDeployArchive(p, input.projectId, null, null),
  }),
];
