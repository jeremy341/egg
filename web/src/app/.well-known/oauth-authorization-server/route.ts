import type { NextRequest } from "next/server";
import { authorizationServerMetadata } from "@/server/auth/oauth-server";
import { jsonWithEtag } from "@/server/etag";

/**
 * RFC 8414 authorization-server metadata. Identical for every visitor, so it
 * is safe to cache publicly and supports conditional GETs like /openapi.json.
 */
export function GET(req?: NextRequest) {
  return jsonWithEtag(req, authorizationServerMetadata(), "public, max-age=300");
}
