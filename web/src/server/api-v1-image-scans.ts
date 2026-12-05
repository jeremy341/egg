import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { endpoint, NOT_FOUND_NOTE, projectIdInput, deploymentIdInput, type Endpoint } from "@/server/api-v1-kit";
import { getDb, schema } from "@/server/db";
import { dockerImageTag } from "@/server/deploy/remote";
import { serverDiscriminator } from "@/server/deploy/layout";
import { HttpError, notFound } from "@/server/http";
import { scanProjectImage } from "@/server/image-scans";
import { getProjectForUser, getReadableProject } from "@/server/projects";

const summarySchema = z.object({
  critical: z.number().int().nonnegative(),
  high: z.number().int().nonnegative(),
  medium: z.number().int().nonnegative(),
  low: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative(),
});

const scanResponseSchema = z.discriminatedUnion("scanned", [
  z.object({
    scanned: z.literal(false),
    reason: z.literal("scanner_missing"),
    imageRef: z.string(),
  }),
  z.object({
    scanned: z.literal(true),
    id: z.string(),
    projectId: z.string(),
    imageRef: z.string(),
    deploymentId: z.string().nullable(),
    scanner: z.literal("trivy"),
    scannedAt: z.string(),
    summary: summarySchema,
  }),
]);

const scanRowSchema = z.object({
  id: z.string(),
  imageRef: z.string(),
  deploymentId: z.string().nullable(),
  scanner: z.string(),
  scannedAt: z.string(),
  summary: summarySchema,
});

const scanBody = {
  imageRef: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .optional()
    .describe("Image reference to scan. Defaults to the selected ready deployment's Egg image tag."),
  deploymentId: deploymentIdInput.optional().describe("Ready deployment to associate with the scan and use as the image when imageRef is omitted. Defaults to the current production deployment."),
};

type DeploymentImageTarget = Pick<typeof schema.deployments.$inferSelect, "id" | "releaseId" | "env">;

async function selectedDeployment(projectId: string, deploymentId: string): Promise<DeploymentImageTarget> {
  const db = await getDb();
  const deployment = await db
    .select({ id: schema.deployments.id, projectId: schema.deployments.projectId, state: schema.deployments.state, releaseId: schema.deployments.releaseId, env: schema.deployments.env })
    .from(schema.deployments)
    .where(and(eq(schema.deployments.id, deploymentId), eq(schema.deployments.projectId, projectId)))
    .get();
  if (!deployment) throw notFound("Deployment not found");
  if (deployment.state !== "ready") throw new HttpError(409, "Only a ready deployment can be scanned.", "conflict");
  return deployment;
}

async function currentProductionDeployment(projectId: string): Promise<DeploymentImageTarget> {
  const db = await getDb();
  const deployment = await db
    .select({ id: schema.deployments.id, releaseId: schema.deployments.releaseId, env: schema.deployments.env })
    .from(schema.deployments)
    .where(
      and(
        eq(schema.deployments.projectId, projectId),
        eq(schema.deployments.env, "production"),
        eq(schema.deployments.state, "ready"),
        eq(schema.deployments.isCurrent, true)
      )
    )
    .limit(1)
    .get();
  if (!deployment) throw new HttpError(409, "There is no current ready production image to scan. Supply imageRef or a ready deploymentId.", "conflict");
  return deployment;
}

function imageTagForDeployment(project: { slug: string; serverId: string }, deployment: DeploymentImageTarget): string {
  return dockerImageTag(project.slug, deployment.releaseId, deployment.env === "preview", serverDiscriminator(project.serverId));
}

/** Scan an explicitly supplied image or the Egg-tagged image of a ready deployment. */
export async function apiScanProjectImage(
  p: Principal,
  projectId: string,
  input: { imageRef?: string; deploymentId?: string }
) {
  requireScope(p, "projects:write");
  const project = await getProjectForUser(p.userId, projectId);

  let deployment: DeploymentImageTarget | undefined;
  if (input.deploymentId) deployment = await selectedDeployment(project.id, input.deploymentId);

  let imageRef = input.imageRef;
  if (imageRef === undefined) {
    if (project.deploymentMode === "native") {
      throw new HttpError(409, "This native project has no deployed image. Supply imageRef to scan one on its server.", "conflict");
    }
    deployment ??= await currentProductionDeployment(project.id);
    imageRef = imageTagForDeployment(project, deployment);
  }
  const scanDeploymentId = input.deploymentId ?? deployment?.id;
  const result = await scanProjectImage({
    project,
    imageRef,
    ...(scanDeploymentId === undefined ? {} : { deploymentId: scanDeploymentId }),
  });
  if (!result.scanned) return result;

  const { critical, high, medium, low, unknown } = result;
  return {
    scanned: true as const,
    id: result.id,
    projectId: result.projectId,
    imageRef: result.imageRef,
    deploymentId: result.deploymentId,
    scanner: result.scanner,
    scannedAt: result.scannedAt,
    summary: { critical, high, medium, low, unknown },
  };
}

/** List the newest 50 image scans without selecting or returning their private report JSON. */
export async function apiListProjectImageScans(p: Principal, projectId: string) {
  requireScope(p, "projects:read");
  const project = await getReadableProject(p.userId, projectId);
  const db = await getDb();
  const rows = await db
    .select({
      id: schema.imageScanFindings.id,
      imageRef: schema.imageScanFindings.imageRef,
      deploymentId: schema.imageScanFindings.deploymentId,
      scanner: schema.imageScanFindings.scanner,
      scannedAt: schema.imageScanFindings.scannedAt,
      criticalCount: schema.imageScanFindings.criticalCount,
      highCount: schema.imageScanFindings.highCount,
      mediumCount: schema.imageScanFindings.mediumCount,
      lowCount: schema.imageScanFindings.lowCount,
      unknownCount: schema.imageScanFindings.unknownCount,
    })
    .from(schema.imageScanFindings)
    .where(eq(schema.imageScanFindings.projectId, project.id))
    .orderBy(desc(schema.imageScanFindings.scannedAt))
    .limit(50);

  return {
    scans: rows.map((row) => ({
      id: row.id,
      imageRef: row.imageRef,
      deploymentId: row.deploymentId,
      scanner: row.scanner,
      scannedAt: row.scannedAt.toISOString(),
      summary: {
        critical: row.criticalCount,
        high: row.highCount,
        medium: row.mediumCount,
        low: row.lowCount,
        unknown: row.unknownCount,
      },
    })),
  };
}

export const IMAGE_SCAN_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "scan_project_image",
    method: "POST",
    path: "/projects/{projectId}/image-scan",
    scope: "projects:write",
    // Image scans open a long-running SSH command on the owner's container.
    bucket: "ssh",
    tag: "Projects",
    summary: "Scan a deployed project image",
    description:
      "Run the operator-provided Trivy scanner on an image from the project's Nest server. Supply imageRef to choose an image explicitly. Otherwise, a supplied ready deploymentId selects that release; with no deploymentId Egg uses the current ready production deployment. Dockerfile projects scan their Egg release image tag, and Compose projects scan the validated primary Compose image retagged for that release. A native project has no default image, but can scan an explicit imageRef. The stored JSON report is private; this response contains severity counts only. The scanner must be installed on the project server. " +
      NOT_FOUND_NOTE,
    pathParams: { projectId: projectIdInput },
    body: scanBody,
    response: scanResponseSchema,
    errors: [400, 404, 409, 502, 504],
    run: (p, i) => apiScanProjectImage(p, i.projectId, i),
  }),
  endpoint({
    id: "list_project_image_scans",
    method: "GET",
    path: "/projects/{projectId}/image-scans",
    scope: "projects:read",
    bucket: "read",
    tag: "Projects",
    summary: "List a project's image scan summaries",
    description:
      "List the newest 50 Trivy scans for a project, including image and deployment references, timestamps, and severity counts. Raw Trivy reports are never returned. " +
      NOT_FOUND_NOTE,
    pathParams: { projectId: projectIdInput },
    response: z.object({ scans: z.array(scanRowSchema) }),
    errors: [400, 404],
    run: (p, i) => apiListProjectImageScans(p, i.projectId),
  }),
];
