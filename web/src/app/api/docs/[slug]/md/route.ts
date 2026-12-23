import type { NextRequest } from "next/server";
import { getCurrentUser } from "@/server/auth/current";
import { etagFor, etagMatches } from "@/server/etag";
import { buildDocsMarkdown } from "@/server/docs-export";

type RouteContext = { params: Promise<{ slug: string }> };

export async function GET(request: NextRequest, { params }: RouteContext) {
  if (!(await getCurrentUser())) {
    return Response.json({ error: { code: "unauthorized", message: "Sign in required" } }, { status: 401 });
  }

  const { slug } = await params;
  const markdown = await buildDocsMarkdown(slug);
  if (markdown === null) {
    return new Response("Not found\n", {
      status: 404,
      headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const etag = etagFor(markdown);
  const headers = {
    "Cache-Control": "private, max-age=3600",
    "Content-Type": "text/markdown; charset=utf-8",
    ETag: etag,
  };
  if (etagMatches(request.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers });
  return new Response(markdown, { headers });
}
