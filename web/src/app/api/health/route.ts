import { sql } from "drizzle-orm";
import { getDb } from "@/server/db";

const CACHE_MS = 2_000;

let cached: { healthy: boolean; expiresAt: number } | null = null;
let inFlight: Promise<boolean> | null = null;

async function databaseIsHealthy(): Promise<boolean> {
  if (cached && cached.expiresAt > Date.now()) return cached.healthy;
  if (inFlight) return inFlight;

  const check = (async () => {
    let healthy = false;
    try {
      const db = await getDb();
      await db.get(sql`select 1`);
      healthy = true;
    } catch {
      // The response intentionally exposes no database details.
    }
    cached = { healthy, expiresAt: Date.now() + CACHE_MS };
    return healthy;
  })();

  inFlight = check;
  try {
    return await check;
  } finally {
    if (inFlight === check) inFlight = null;
  }
}

export async function GET() {
  const healthy = await databaseIsHealthy();
  return Response.json(
    { status: healthy ? "ok" : "unavailable" },
    {
      status: healthy ? 200 : 503,
      headers: { "Cache-Control": "no-store" },
    },
  );
}
