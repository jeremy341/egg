import { NextResponse, type NextRequest } from "next/server";
import { callEndpoint, endpointById, enforceApiRate } from "@/server/api-v1";
import { PROMETHEUS_CONTENT_TYPE } from "@/server/api-v1-metrics";
import { authenticate, readBodyFields } from "@/server/api-v1-http";
import { handle, HttpError } from "@/server/http";

type Ctx = { params: Promise<Record<string, string | string[] | undefined>> };

/**
 * The Prometheus exporter answers in text exposition format, not JSON, so it
 * gets its own route instead of the shared v1Route. Same auth, rate limit and
 * error handling; same no-store cache rule as every authenticated response.
 */
export const GET = handle<Ctx>(
  async (req: NextRequest) => {
    const ep = endpointById("get_prometheus_metrics");
    if (!ep) throw new Error("Unknown API endpoint: get_prometheus_metrics");

    const principal = await authenticate(req);
    enforceApiRate(principal, ep.bucket);
    const body = await readBodyFields(ep, req);
    const text = await callEndpoint(principal, ep, body);
    if (typeof text !== "string") throw new HttpError(500, "Metrics export produced no text.", "internal");
    return new NextResponse(text, {
      status: ep.status,
      headers: { "Cache-Control": "no-store", "Content-Type": PROMETHEUS_CONTENT_TYPE },
    });
  },
  { skipOriginCheck: true }
);
