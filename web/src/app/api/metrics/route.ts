import { config } from "@/server/config";
import { safeEqual } from "@/server/crypto";
import { collectMetrics, renderMetrics } from "@/server/metrics";
import { enforceIngress } from "@/server/rate-limit";
import { HttpError } from "@/server/http";

const CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

function plain(body: string, status: number, headers: Record<string, string> = {}) {
  return new Response(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
      ...headers,
    },
  });
}

export async function GET(request: Request) {
  // Reading a header first keeps the build from prerendering this route with the settings it had then.
  const authorization = request.headers.get("authorization") ?? "";
  const token = config().METRICS_TOKEN;
  if (!token) return plain("Not Found\n", 404);

  try {
    enforceIngress(request.headers, "metrics");
  } catch (error) {
    if (error instanceof HttpError && error.status === 429) {
      return plain(`${error.message}\n`, 429, error.headers);
    }
    throw error;
  }

  const match = /^Bearer\s+([^\s]+)$/i.exec(authorization);
  if (!match || !safeEqual(match[1], token)) {
    return plain("Unauthorized\n", 401, { "WWW-Authenticate": "Bearer" });
  }

  const text = renderMetrics(await collectMetrics());
  return new Response(text, {
    status: 200,
    headers: { "Cache-Control": "no-store", "Content-Type": CONTENT_TYPE },
  });
}
