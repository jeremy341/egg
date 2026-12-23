import { eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { audit } from "@/server/audit";
import { SESSION_COOKIE, createSession, sessionCookieOptions } from "@/server/auth/session";
import { safeNextPath } from "@/server/auth/redirect";
import { config } from "@/server/config";
import { sha256Hex } from "@/server/crypto";
import { getDb, schema } from "@/server/db";
import { handle } from "@/server/http";
import { clientIp, enforcePersistentRateLimit, enforceRateLimit } from "@/server/rate-limit";
import { redeemLoginLinkDetailed } from "@/server/login-links";

const INVALID_LINK = "login_link_invalid";

function invalidLinkResponse() {
  const url = new URL("/login", config().APP_URL);
  url.searchParams.set("error", INVALID_LINK);
  const response = NextResponse.redirect(url, 303);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

/** Link scanners may follow the link, but this GET only opens the confirmation page. */
export const GET = handle(async (req: NextRequest) => {
  const token = req.nextUrl.searchParams.get("token") ?? "";
  const next = req.nextUrl.searchParams.get("next");
  const url = new URL("/login/link", config().APP_URL);
  if (token) url.searchParams.set("token", token);
  if (next) url.searchParams.set("next", next);
  const response = NextResponse.redirect(url, 303);
  response.headers.set("Cache-Control", "no-store");
  return response;
});

/** Spend the token only after the visitor presses the confirmation button. */
export const POST = handle(async (req: NextRequest) => {
  const token = req.nextUrl.searchParams.get("token") ?? "";
  const digest = sha256Hex(token);
  const ip = clientIp(req.headers);
  if (ip) {
    enforceRateLimit("signIn", ip);
    await enforcePersistentRateLimit("signIn", ip);
  }
  const linkKey = `login-link:${digest}`;
  enforceRateLimit("signIn", linkKey);
  await enforcePersistentRateLimit("signIn", linkKey);

  const redeemed = await redeemLoginLinkDetailed(token);
  if (!redeemed) return invalidLinkResponse();
  const { userId, hostIssued } = redeemed;

  const db = await getDb();
  const account = await db
    .select({ status: schema.users.status })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .get();
  if (!account || account.status === "suspended") return invalidLinkResponse();

  const oldToken = req.cookies.get(SESSION_COOKIE)?.value;
  const session = await createSession(userId, req.headers.get("user-agent"), oldToken, { freshAuth: hostIssued });
  await audit(userId, "auth.login_link_use", undefined, undefined, { level: "instance" });

  const next = safeNextPath(req.nextUrl.searchParams.get("next"), "/projects");
  const response = NextResponse.redirect(new URL(next, config().APP_URL), 303);
  response.headers.set("Cache-Control", "no-store");
  response.cookies.set(SESSION_COOKIE, session.token, sessionCookieOptions(session.expiresAt));
  return response;
});
