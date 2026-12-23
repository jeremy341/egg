import { NextResponse } from "next/server";
import { config } from "@/server/config";
import { HttpError } from "@/server/http";
import { clientIp, enforceRateLimit } from "@/server/rate-limit";

/** Applies the address-based sign-in limit; without a trusted address, no address bucket applies. */
export function throttleSignIn(req: Request): NextResponse | null {
  const ip = clientIp(req.headers);
  if (!ip) return null;
  try {
    enforceRateLimit("signIn", ip);
    return null;
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    const url = new URL("/login", config().APP_URL);
    url.searchParams.set("error", "rate_limited");
    return NextResponse.redirect(url, { status: 303, headers: err.headers });
  }
}
