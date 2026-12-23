import { NextResponse } from "next/server";
import { readBuildEnv } from "@/server/builds/env";
import { authenticateBuildCredential } from "@/server/builds/token";
import { handle } from "@/server/http";
import { enforceRateLimit } from "@/server/rate-limit";

/** Build credentials stay in the Authorization header, never in URLs, logs, or caches. */
export const GET = handle(
  async (req) => {
    const target = new URL(req.url).searchParams.get("env") === "preview" ? "preview" : "production";
    const projectId = await authenticateBuildCredential(req.headers, target === "preview" ? "env_preview" : "env_production");
    enforceRateLimit("buildEnv", projectId);
    const vars = await readBuildEnv(projectId, target);
    return NextResponse.json(vars, { headers: { "Cache-Control": "no-store" } });
  },
  { skipOriginCheck: true }
);
