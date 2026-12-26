import { bearerFrom } from "@/server/api-tokens";
import { readCappedText } from "@/server/api-v1-http";
import { HttpError } from "@/server/http";
import { scimPrincipalFor, type ScimPrincipal } from "@/server/scim";

/** HTTP glue for `/api/scim/v2`: SCIM content type, SCIM error bodies, and bearer authentication. */

export const SCIM_CONTENT_TYPE = "application/scim+json";
export const SCIM_ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";
export const SCIM_LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const MAX_BODY_BYTES = 64 * 1024;

/** SCIM `scimType` values for the errors this API raises. Other 400s are `invalidValue`. */
const SCIM_TYPES = new Set(["invalidFilter", "invalidSyntax", "invalidValue", "mutability", "uniqueness"]);

export function scimResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": SCIM_CONTENT_TYPE, "Cache-Control": "no-store", ...headers },
  });
}

function scimErrorBody(status: number, detail: string, scimType?: string) {
  return {
    schemas: [SCIM_ERROR_SCHEMA],
    status: String(status),
    ...(scimType ? { scimType } : {}),
    detail,
  };
}

/** Map any failure to a SCIM error body. Unexpected errors say nothing about their cause. */
export function scimErrorResponse(err: unknown): Response {
  if (err instanceof HttpError) {
    const scimType =
      err.status === 409 ? "uniqueness" : err.status === 400 && SCIM_TYPES.has(err.code) ? err.code : err.status === 400 ? "invalidValue" : undefined;
    return scimResponse(scimErrorBody(err.status, err.message, scimType), err.status, err.headers);
  }
  console.error("SCIM request failed", err instanceof Error ? err.name : "unknown error");
  return scimResponse(scimErrorBody(500, "The SCIM request failed."), 500);
}

/**
 * Authenticate the bearer token, then run the handler. Any failure becomes a SCIM error body.
 * Writes honor the same maintenance freeze as the public API: reads keep working during it.
 */
export async function scimHandler(req: Request, run: (p: ScimPrincipal) => Promise<Response>): Promise<Response> {
  try {
    const principal = await scimPrincipalFor(bearerFrom(req));
    if (req.method !== "GET" && req.method !== "HEAD") {
      const { maintenanceBlocksUser, maintenanceError } = await import("@/server/maintenance");
      if (await maintenanceBlocksUser(principal.actorId)) throw maintenanceError();
    }
    return await run(principal);
  } catch (err) {
    return scimErrorResponse(err);
  }
}

/** A JSON request body, size-capped. Malformed JSON is a SCIM syntax error. */
export async function readScimJson(req: Request): Promise<unknown> {
  const text = await readCappedText(req, MAX_BODY_BYTES);
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "The request body is not valid JSON.", "invalidSyntax");
  }
}

/** The `filter` query: only `userName eq "value"` is supported. Nothing else is accepted. */
export function parseUserNameFilter(raw: string | null): string | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const match = /^\s*userName\s+eq\s+"([^"]*)"\s*$/i.exec(raw);
  if (!match) throw new HttpError(400, 'Only filter=userName eq "value" is supported.', "invalidFilter");
  return match[1].trim().toLowerCase();
}

/** A positive integer query parameter, or the default when absent. */
export function pageParam(raw: string | null, fallback: number, max: number, name: string): number {
  if (raw === null || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new HttpError(400, `${name} must be a whole number.`, "invalidValue");
  const value = Number(raw);
  if (value > max) throw new HttpError(400, `${name} must be ${max} or less.`, "invalidValue");
  return value;
}
