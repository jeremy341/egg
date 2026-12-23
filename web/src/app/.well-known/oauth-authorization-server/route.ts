import type { NextRequest } from "next/server";
import { authorizationServerMetadata } from "@/server/auth/oauth-server";
import { jsonWithEtag } from "@/server/etag";

/** Public RFC 8414 metadata with conditional GET support. */
export function GET(req?: NextRequest) {
  return jsonWithEtag(req, authorizationServerMetadata(), "public, max-age=300");
}
