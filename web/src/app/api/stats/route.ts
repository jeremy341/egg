import type { NextRequest } from "next/server";
import { connection } from "next/server";
import { jsonWithEtag } from "@/server/etag";
import { getPublicStats } from "@/server/stats-cache";

/** Public counts are aggregated and contain no user or project identifiers. */
export async function GET(req: NextRequest) {
  await connection();
  const stats = await getPublicStats();
  return jsonWithEtag(req, stats, "public, max-age=300");
}
