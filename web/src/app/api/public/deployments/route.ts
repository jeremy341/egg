import type { NextRequest } from "next/server";
import { connection } from "next/server";
import { jsonWithEtag } from "@/server/etag";
import { handle } from "@/server/http";
import { getPublicFeed } from "@/server/public-feed-cache";
import { clientIp, enforceRateLimit } from "@/server/rate-limit";

/** Exposes only public repositories and fields; responses are cached and rate-limited. */
export const GET = handle(async (req: NextRequest) => {
  await connection();
  enforceRateLimit("publicFeed", clientIp(req.headers) ?? "unknown-client");
  const deployments = await getPublicFeed();
  return jsonWithEtag(req, { deployments }, "public, max-age=60");
});
