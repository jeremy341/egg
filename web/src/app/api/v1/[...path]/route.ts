import type { NextRequest } from "next/server";
import { ENDPOINTS } from "@/server/api-v1";
import { jsonResponse, v1Route } from "@/server/api-v1-http";

/**
 * Answers every listed operation that has no route file of its own. ENDPOINTS drives OpenAPI, MCP and
 * the CLI, so an entry has to answer over REST too. Access protection stays unmounted until its owner
 * decides how it should work.
 */
const ROUTES = ENDPOINTS.filter((ep) => ep.path !== "/domains/{domainId}/protection").map((ep) => ({
  method: ep.method as string,
  parts: ep.path.slice(1).split("/"),
  handler: v1Route(ep.id),
}));

async function dispatch(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  const { path } = await ctx.params;
  for (const route of ROUTES) {
    if (route.method !== req.method || route.parts.length !== path.length) continue;
    const params: Record<string, string> = {};
    const fits = route.parts.every((part, i) => {
      if (!part.startsWith("{")) return part === path[i];
      params[part.slice(1, -1)] = path[i];
      return true;
    });
    if (fits) return route.handler(req, { params: Promise.resolve(params) });
  }
  return jsonResponse({ error: { code: "not_found", message: "No such API operation." } }, 404);
}

export { dispatch as DELETE, dispatch as GET, dispatch as PATCH, dispatch as POST, dispatch as PUT };
