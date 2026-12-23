import type { NextRequest } from "next/server";
import { connection } from "next/server";
import { jsonWithEtag } from "@/server/etag";
import { getCachedNestStatus } from "@/server/nest-status-cache";

/** Public requests read cached checks; only the scheduled worker starts them. */
export async function GET(req: NextRequest) {
  await connection();
  const status = await getCachedNestStatus();
  return jsonWithEtag(req, status, "public, max-age=60");
}
