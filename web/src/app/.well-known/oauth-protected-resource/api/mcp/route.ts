import type { NextRequest } from "next/server";
import { config } from "@/server/config";
import { jsonWithEtag } from "@/server/etag";
import { protectedResourceMetadata } from "@/server/oauth";

/** RFC 9728 metadata advertised by `/api/mcp` responses. */
export function GET(req?: NextRequest) {
  return jsonWithEtag(req, protectedResourceMetadata(config().APP_URL), "public, max-age=300");
}
