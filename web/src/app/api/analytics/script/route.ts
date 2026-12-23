import { type NextRequest } from "next/server";
import { featuresForKey, NO_FEATURES } from "@/server/analytics-config";
import { buildScript } from "@/server/analytics-script";

/** Unknown keys receive the plain script so this route cannot reveal key validity. */
export async function GET(req: NextRequest) {
  const key = req.nextUrl.searchParams.get("key") ?? "";
  const found = key.startsWith("nda_") ? await featuresForKey(key).catch(() => null) : null;
  const f = found?.features ?? NO_FEATURES;
  const script = buildScript({
    clicks: f.clicks,
    time: f.time,
    goals: f.funnel ? f.steps.filter((s) => s.kind === "track").map((s) => s.value) : [],
    referrers: f.referrers,
    campaigns: f.campaigns,
    utmAllowlist: f.utmAllowlist,
    vitals: f.vitals,
    events: f.events,
    live: f.live,
    retention: f.retention,
  });
  return new Response(script, {
    headers: {
      "content-type": "application/javascript; charset=utf-8",
      // Short for a keyed script so a switch takes effect within minutes.
      "cache-control": key ? "public, max-age=300" : "public, max-age=3600",
      "access-control-allow-origin": "*",
    },
  });
}
