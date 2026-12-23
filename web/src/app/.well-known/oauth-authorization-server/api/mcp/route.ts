import { NextResponse } from "next/server";
import { authorizationServerMetadata } from "@/server/auth/oauth-server";
import { handle } from "@/server/http";

/** RFC 8414 metadata at the path MCP clients derive from `/api/mcp`. */
export const GET = handle(async () =>
  NextResponse.json(authorizationServerMetadata(), { headers: { "Cache-Control": "no-store" } })
);
