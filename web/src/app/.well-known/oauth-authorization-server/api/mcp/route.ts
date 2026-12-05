import { NextResponse } from "next/server";
import { authorizationServerMetadata } from "@/server/auth/oauth-server";
import { handle } from "@/server/http";

/**
 * The path-inserted well-known copy for the MCP server URL (`/api/mcp`):
 * `/.well-known/oauth-authorization-server/api/mcp`. MCP clients build this
 * path from the server URL they were given, so it serves the same RFC 8414
 * document as the root well-known route one level up.
 */
export const GET = handle(async () =>
  NextResponse.json(authorizationServerMetadata(), { headers: { "Cache-Control": "no-store" } })
);
