import type { NextRequest } from "next/server";
import { getCurrentUser } from "@/server/auth/current";
import { etagFor, etagMatches } from "@/server/etag";
import { buildLlmsTxt } from "@/server/docs-export";

export async function GET(request: NextRequest) {
  if (!(await getCurrentUser())) {
    return new Response("Sign in required\n", {
      status: 401,
      headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const body = buildLlmsTxt();
  const etag = etagFor(body);
  const headers = {
    "Cache-Control": "private, max-age=3600",
    "Content-Type": "text/plain; charset=utf-8",
    ETag: etag,
  };
  if (etagMatches(request.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers });
  return new Response(body, { headers });
}
