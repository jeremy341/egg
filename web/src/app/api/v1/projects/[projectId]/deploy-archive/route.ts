import { NextResponse, type NextRequest } from "next/server";
import { endpointById, enforceApiRate } from "@/server/api-v1";
import { authenticate } from "@/server/api-v1-http";
import { apiDeployArchive } from "@/server/api-v1-deploy-archive";
import { requireScope, tokenAllowsProject } from "@/server/api-tokens";
import { handle, notFound } from "@/server/http";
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
    const rawLength = req.headers.get("content-length");
    const contentLength = rawLength !== null && /^\d+$/.test(rawLength) ? Number(rawLength) : null;
    const result = await apiDeployArchive(principal, input.projectId, req.body, contentLength);
    return NextResponse.json(result, {
      status: ep.status,
      headers: { "Cache-Control": "no-store" },
    });
  },
  { skipOriginCheck: true }
);
