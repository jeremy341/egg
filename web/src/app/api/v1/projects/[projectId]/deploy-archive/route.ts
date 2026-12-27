import { createReadStream, rmSync } from "node:fs";
import { Readable } from "node:stream";
import { NextResponse, type NextRequest } from "next/server";
import { fingerprintOf, idempotencyKeyFrom, withIdempotency } from "@/server/api-idempotency";
import { endpointById, enforceApiRate } from "@/server/api-v1";
import { authenticate, httpErrorResponse } from "@/server/api-v1-http";
import { apiDeployArchive } from "@/server/api-v1-deploy-archive";
import { requireScope, tokenAllowsProject } from "@/server/api-tokens";
import { MAX_DEPLOY_ARCHIVE_BYTES } from "@/server/builds/archives";
import { reserveUploadSlot, streamArchiveToFile } from "@/server/builds/uploads";
import { handle, HttpError, notFound } from "@/server/http";
import { getProjectForUser } from "@/server/projects";
import { enforceIngress } from "@/server/rate-limit";

type Ctx = { params: Promise<{ projectId: string }> };

/** Raw archive bodies need a route that streams the request instead of parsing JSON fields. */
export const POST = handle<Ctx>(
  async (req: NextRequest, ctx) => {
    // The proxy skips this route so the archive is not buffered, so the address limits and bans apply here.
    enforceIngress(req.headers, "all");

    const ep = endpointById("deploy_project_archive");
    if (!ep) throw new Error("Unknown API endpoint: deploy_project_archive");

    const principal = await authenticate(req);
    enforceApiRate(principal, ep.bucket);
    if (ep.scope) requireScope(principal, ep.scope);

    const { projectId } = await ctx.params;
    const input = ep.input.parse({ projectId }) as { projectId: string };
    if (!tokenAllowsProject(principal, input.projectId)) {
      throw notFound("Project not found");
    }
    const idemKey = idempotencyKeyFrom(req);
    const rawLength = req.headers.get("content-length");
    const contentLength = rawLength !== null && /^\d+$/.test(rawLength) ? Number(rawLength) : null;
    const deploy = async (body: ReadableStream<Uint8Array> | null, length: number | null) => {
      const result = await apiDeployArchive(principal, input.projectId, body, length);
      return NextResponse.json(result, {
        status: ep.status,
        headers: { "Cache-Control": "no-store" },
      });
    };
    if (idemKey === null) return deploy(req.body, contentLength);

    if (contentLength !== null && contentLength > MAX_DEPLOY_ARCHIVE_BYTES) {
      throw new HttpError(413, "That archive is too large.", "too_large");
    }
    // Before the slot and the body: without this, any token could hold another account's upload slots.
    await getProjectForUser(principal.userId, input.projectId);
    // The key is bound to the archive's bytes, so they are staged on disk and hashed before anything is queued.
    const release = reserveUploadSlot(input.projectId);
    let staged: Awaited<ReturnType<typeof streamArchiveToFile>>;
    try {
      staged = await streamArchiveToFile(req.body, { maxBytes: MAX_DEPLOY_ARCHIVE_BYTES });
    } finally {
      release();
    }
    try {
      return await withIdempotency({
        scope: principal.tokenId,
        key: idemKey,
        fingerprint: fingerprintOf(req.method, req.nextUrl.pathname + req.nextUrl.search, staged.sha256),
        run: async () => {
          const file = createReadStream(staged.file);
          try {
            return await deploy(Readable.toWeb(file) as ReadableStream<Uint8Array>, staged.bytes);
          } catch (err) {
            if (err instanceof HttpError) return httpErrorResponse(err);
            throw err;
          } finally {
            file.destroy();
          }
        },
      });
    } finally {
      rmSync(staged.file, { force: true });
    }
  },
  { skipOriginCheck: true }
);
