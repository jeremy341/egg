import { NextResponse, type NextRequest } from "next/server";
import { connection } from "next/server";
import { jsonWithEtag } from "@/server/etag";
import { getPublicCollection } from "@/server/status-collections";

type Ctx = { params: Promise<{ key: string }> };

/** Public JSON for a published collection; it contains no account identity. */
export async function GET(req: NextRequest, { params }: Ctx) {
  await connection();
  const { key } = await params;
  const collection = await getPublicCollection(key);
  if (!collection) {
    return NextResponse.json(
      { error: { code: "not_found", message: "Status page not found" } },
      { status: 404, headers: { "Cache-Control": "no-store" } }
    );
  }
  return jsonWithEtag(req, collection, "public, max-age=60");
}
