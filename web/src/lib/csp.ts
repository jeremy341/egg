/** Cloudflare's widget: its script and the frame the challenge runs in. */
const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";

/** The pages whose form post ends in a redirect to another site. */
export const OAUTH_CONSENT_PATHS = ["/oauth/consent", "/oauth/public-consent"];

type PolicyOptions = { production: boolean; turnstile: boolean; externalForm?: boolean };

/**
 * The page policy. next.config.ts sends it without the widget's origin, and src/proxy.ts replaces it with the wider
 * one while Turnstile is configured: the keys are read at runtime, because the Docker image is built without them.
 * Imported by next.config.ts, so this file takes no "@/" imports.
 */
export function contentSecurityPolicy({ production, turnstile, externalForm = false }: PolicyOptions): string {
  const widget = turnstile ? ` ${TURNSTILE_ORIGIN}` : "";
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${production ? "" : " 'unsafe-eval'"}${widget}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    `connect-src 'self'${production ? "" : " ws: wss:"}`,
    ...(turnstile ? [`frame-src 'self'${widget}`] : []),
    "frame-ancestors 'none'",
    "base-uri 'self'",
    // Browsers also apply form-action to the redirect that answers a form post. The OAuth consent forms post here
    // and are redirected to the app's own address (https, or http on a loopback host), so their pages allow both.
    externalForm ? "form-action 'self' https: http:" : "form-action 'self'",
    "object-src 'none'",
  ].join("; ");
}
