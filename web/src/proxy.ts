import { NextResponse, type NextRequest } from "next/server";
import { expireOauthCookie, oauthCookieName, RETURN_COOKIE } from "@/server/auth/oauth-cookie";
import { readSessionToken } from "@/server/auth/session-cookie";
import { resumableOauthPath } from "@/server/auth/redirect";
import { contentSecurityPolicy } from "@/lib/csp";
import { trustProxyEnabled, turnstileConfigured } from "@/server/config";
import { refusalText, admitRequest, type Admission } from "@/server/rate-limit-core";
import { recordIngress } from "@/server/backend-metrics";

/** Public JSON routes also receive the stricter `ingressJson` limit. */
const PUBLIC_JSON = [/^\/api\/stats$/, /^\/api\/public\//, /^\/api\/status\//];

/** Fast cookie gate only; server routes validate session expiry and revocation. */
const PUBLIC = [
  /^\/$/,
  /^\/login$/,
  /^\/login\/link$/,
  /^\/api\/health$/,
  // The metrics route checks its own bearer token.
  /^\/api\/metrics$/,
  /^\/api\/auth\//,
  /^\/api\/webhooks\//,
  /^\/api\/hooks\//,
  // Build handlers check scoped bearer credentials; uploads stream around the proxy.
  /^\/api\/builds\/(?:upload|env)$/,
  // Public analytics assets and status pages.
  /^\/api\/analytics\/script$/,
  /^\/api\/collect\//,
  /^\/status\//,
  // Public stats; API and agent handlers check their own bearer token.
  /^\/stats$/,
  /^\/api\/stats$/,
  // Owners opt in to rows in this public feed.
  /^\/api\/public\/deployments$/,
  // Public instance and collection status; project status pages render server-side.
  /^\/nest-status$/,
  /^\/api\/status\//,
  // Only the anonymous intake is public; its handler checks origin, rate and size.
  /^\/api\/security-reports$/,
  /^\/api\/v1\//,
  // OAuth handlers enforce their own limits, consent and session checks.
  /^\/api\/oauth\/(?:authorize|register|token|revoke)$/,
  /^\/api\/mcp$/,
];

/** Wildcard CORS is safe because this API uses bearer tokens and never reads browser cookies or credentials. */
const API_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Expose-Headers": "Retry-After",
  "Access-Control-Max-Age": "600",
};

/** Signed-out visitors are redirected only from dashboard routes. */
const DASHBOARD = new RegExp("^/(account|activity|admin|connect|container|deployments|developer|domains|invite|logs|organizations|projects|resources|new)(/|$)");

/** The 429 for a refused request: a short plain body and Retry-After, never a redirect. */
function refused(admission: Extract<Admission, { refused: true }>, pathname: string) {
  const headers: Record<string, string> = {
    "Content-Type": "text/plain; charset=utf-8",
    "Retry-After": String(admission.retryAfterSeconds),
    "Cache-Control": "no-store",
  };
  // Cross-origin API clients need CORS to read Retry-After.
  if (pathname.startsWith("/api/v1/")) Object.assign(headers, API_CORS);
  return new NextResponse(`${refusalText(admission.banned, admission.retryAfterSeconds)}\n`, { status: 429, headers });
}

/** Sign-in ends on /projects; an app's authorization request that asked for it continues from there. */
function resumeAuthorization(req: NextRequest) {
  const name = oauthCookieName(RETURN_COOKIE);
  const path = resumableOauthPath(req.cookies.get(name)?.value);
  if (!path) return null;
  const res = NextResponse.redirect(new URL(path, req.nextUrl.origin));
  expireOauthCookie(res, name);
  return res;
}

export function proxy(req: NextRequest) {
  const res = route(req);
  // Every page, not only /login: a client-side navigation keeps the policy of the document it started on.
  if (turnstileConfigured() && !req.nextUrl.pathname.startsWith("/api/")) {
    const production = process.env.NODE_ENV === "production";
    res.headers.set("Content-Security-Policy", contentSecurityPolicy({ production, turnstile: true }));
  }
  return res;
}

function route(req: NextRequest) {
  // Apply ingress limits and temporary bans before route work.
  const path = req.nextUrl.pathname;
  const admission = admitRequest(req.headers, {
    trustProxy: trustProxyEnabled(),
    bucket: PUBLIC_JSON.some((p) => p.test(path)) ? "json" : "all",
  });
  recordIngress(admission.refused);
  if (admission.refused) return refused(admission, path);
  const { pathname } = req.nextUrl;
  // SCIM is server-to-server: it authenticates with its own bearer token and never reads the session cookie.
  if (pathname.startsWith("/api/scim/v2/")) return NextResponse.next();
  if (pathname.startsWith("/api/v1/")) {
    if (req.method === "OPTIONS") return new NextResponse(null, { status: 204, headers: API_CORS });
    const res = NextResponse.next();
    for (const [k, v] of Object.entries(API_CORS)) res.headers.set(k, v);
    return res;
  }
  // Serve the public Markdown form through its route handler.
  const markdown = /^\/docs\/([^/]+)\.md$/.exec(pathname);
  if (markdown) return NextResponse.rewrite(new URL(`/docs-md/${markdown[1]}`, req.url));
  if (pathname === "/projects" && req.method === "GET" && readSessionToken(req.cookies)) {
    const resumed = resumeAuthorization(req);
    if (resumed) return resumed;
  }
  if (PUBLIC.some((p) => p.test(pathname))) return NextResponse.next();
  if (readSessionToken(req.cookies)) return NextResponse.next();
  if (!DASHBOARD.test(pathname) && !pathname.startsWith("/api/")) return NextResponse.next();

  if (pathname.startsWith("/api/")) {
    return NextResponse.json(
      { error: { code: "unauthorized", message: "Sign in required" } },
      { status: 401 }
    );
  }
  const url = req.nextUrl.clone();
  url.pathname = "/login";
  url.search = "";
  return NextResponse.redirect(url);
}

export const config = {
  // Next buffers proxied bodies. Keep large uploads in their handlers, which enforce route limits; ingress-limits.test.ts pins this list.
  // The asset exemption applies only outside /api/ so API limits and bans still run.
  matcher: [
    "/((?!_next/static|_next/image|favicon\\.ico|api/builds/upload$|api/webhooks/github$|api/security-reports$|api/projects/[^/]+/files/write$|api/v1/projects/[^/]+/deploy-archive$|(?!api/).*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)",
  ],
};
