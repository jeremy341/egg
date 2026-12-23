import { authenticateUploadCredential } from "@/server/builds/token";
import { acceptUpload, parseUploadHeaders } from "@/server/builds/uploads";
import { handle, ok } from "@/server/http";
import { enforceIngress, enforceRateLimit } from "@/server/rate-limit";

/** Preview and production bearer credentials are environment-scoped and must stay out of URLs. */
export const POST = handle(
  async (req) => {
    enforceIngress(req.headers, "all");
    const { projectId, environment } = await authenticateUploadCredential(req.headers);
    enforceRateLimit("buildUpload", projectId);
    const headers = parseUploadHeaders(req.headers);
    const declared = req.headers.get("content-length");
    const { deploymentId } = await acceptUpload({
      projectId,
      environment,
      headers,
      body: req.body,
      contentLength: declared !== null && /^\d+$/.test(declared) ? Number(declared) : null,
    });
    return ok({ deployment: { id: deploymentId } }, 202);
  },
  { skipOriginCheck: true }
);
