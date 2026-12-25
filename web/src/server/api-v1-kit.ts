import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { assertAccountWideToken, type Principal, type Scope } from "@/server/api-tokens";
import { getDb, schema } from "@/server/db";
import { HttpError, notFound } from "@/server/http";
import { rateLimiter } from "@/server/rate-limit";

// ---------------------------------------------------------------- rate limits

/**
 * `read` and `write` are the two everyday buckets. `ssh` is a small bucket for
 * anything that opens a session to the user's container, or reads a long
 * history, so one token cannot hammer a Nest account. `input` is for terminal
 * keystrokes, which have to be frequent to be usable.
 */
export type Bucket = "read" | "write" | "ssh" | "input";

/** Per token, per minute. */
export const API_LIMITS: Record<Bucket, { limit: number; windowMs: number }> = {
  read: { limit: 120, windowMs: 60_000 },
  write: { limit: 30, windowMs: 60_000 },
  ssh: { limit: 10, windowMs: 60_000 },
  input: { limit: 300, windowMs: 60_000 },
};

/** Count one request for the token's owner in this bucket, or throw 429 with Retry-After. */
export function enforceApiRate(p: Principal, bucket: Bucket): void {
  const { limit, windowMs } = API_LIMITS[bucket];
  const result = rateLimiter().check(`api:${bucket}:${p.userId}`, limit, windowMs);
  if (result.allowed) return;
  const seconds = result.retryAfterSeconds;
  throw new HttpError(
    429,
    `Too many requests. All of your tokens share one budget, so switching tokens will not reset it. Wait ${seconds} second${seconds === 1 ? "" : "s"} and try again.`,
    "rate_limited",
    { "Retry-After": String(seconds) }
  );
}

// -------------------------------------------------------- endpoint descriptions

type Shape = z.ZodRawShape;
type Empty = Record<never, never>;

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type Endpoint = {
  /** The MCP tool name and the OpenAPI operationId. */
  id: string;
  method: HttpMethod;
  /** OpenAPI path template, relative to /api/v1. */
  path: string;
  /** The scope a token needs, or null when any valid token may call it (only `get_me`). */
  scope: Scope | null;
  /**
   * The response carries a secret that is shown once. Such a response is never stored for
   * Idempotency-Key replay: a repeat of the request is refused instead of answered again.
   */
  sensitive?: boolean;
  bucket: Bucket;
  /** Success status. */
  status: 200 | 201 | 202;
  tag:
    | "Account"
    | "Projects"
    | "Deployments"
    | "Logs"
    | "Domains"
    | "Resources"
    | "Environment"
    | "Notifications"
    | "Analytics"
    | "Servers"
    | "Activity"
    | "Terminal"
    | "Files"
    | "Jobs";
  summary: string;
  /** Written for an AI agent: what it does, when to use it, what comes back. */
  description: string;
  pathParams: Shape;
  query: Shape;
  body: Shape;
  /** The whole input, flattened (used by MCP tools and for validation). */
  input: z.ZodObject;
  response: z.ZodType;
  /** Extra error statuses beyond 401, 403 and 429. */
  errors: number[];
  readOnly: boolean;
  destructive: boolean;
  /** Largest JSON request body, in bytes. */
  maxBodyBytes: number;
  /** MCP wraps everything this tool returns — success AND errors — in a
   *  nonce-delimited untrusted frame, so remote bytes cannot pose as trusted
   *  text. Defaults to true. Opt out with `untrusted: false` only when both the
   *  payload and every error are static or strictly validated, with no
   *  container, repository, DNS or other remote bytes. */
  untrusted: boolean;
  run: (p: Principal, input: never) => Promise<unknown>;
};

export const DEFAULT_MAX_BODY_BYTES = 100 * 1024;

export function endpoint<P extends Shape = Empty, Q extends Shape = Empty, B extends Shape = Empty>(def: {
  id: string;
  method: HttpMethod;
  path: string;
  scope: Scope | null;
  bucket: Bucket;
  sensitive?: boolean;
  status?: Endpoint["status"];
  tag: Endpoint["tag"];
  summary: string;
  description: string;
  pathParams?: P;
  query?: Q;
  body?: B;
  response: z.ZodType;
  errors?: number[];
  destructive?: boolean;
  /** Set to false to opt out of the default untrusted framing. See `Endpoint`. */
  untrusted?: boolean;
  maxBodyBytes?: number;
  run: (p: Principal, input: z.output<z.ZodObject<P & Q & B>>) => Promise<unknown>;
}): Endpoint {
  const pathParams = (def.pathParams ?? {}) as P;
  const query = (def.query ?? {}) as Q;
  const body = (def.body ?? {}) as B;
  const run = async (p: Principal, input: z.output<z.ZodObject<P & Q & B>>) => {
    await enforceProjectScope(p, input, def.method !== "GET");
    const result = await def.run(p, input);
    return filterProjectCollections(def.id, result, p.projectIds ?? []);
  };
  return {
    id: def.id,
    method: def.method,
    path: def.path,
    scope: def.scope,
    bucket: def.bucket,
    sensitive: def.sensitive,
    status: def.status ?? 200,
    tag: def.tag,
    summary: def.summary,
    description: def.description,
    pathParams,
    query,
    body,
    input: z.object({ ...query, ...body, ...pathParams }).strict(),
    response: def.response,
    errors: def.errors ?? [],
    readOnly: def.method === "GET",
    destructive: def.destructive ?? false,
    maxBodyBytes: def.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    untrusted: def.untrusted ?? true,
    run: run as Endpoint["run"],
  };
}

/**
 * Enforce project scope at the shared endpoint builder, before any endpoint
 * service function can read or mutate project data. Most routes carry a
 * projectId directly; deployments and attached domains use their own ids.
 */
async function enforceProjectScope(p: Principal, input: unknown, write: boolean): Promise<void> {
  const allowed = p.projectIds ?? [];
  if (allowed.length === 0 || !input || typeof input !== "object") return;

  const fields = input as Record<string, unknown>;
  const allowedSet = new Set(allowed);
  const assertProject = (id: string, message = "Project not found") => {
    if (!allowedSet.has(id)) throw notFound(message);
  };

  // A write that names no project acts on the whole account, such as creating a project whose
  // build command runs next to the others, or changing variables that other projects share.
  // A null id or an empty list names no project.
  const namesProject =
    ["projectId", "serviceId", "deploymentId", "domainId"].some((key) => typeof fields[key] === "string") ||
    (Array.isArray(fields.projectIds) && fields.projectIds.length > 0);
  if (write && !namesProject) assertAccountWideToken(p);

  if (typeof fields.projectId === "string") assertProject(fields.projectId);
  // A service is a project under another name.
  if (typeof fields.serviceId === "string") assertProject(fields.serviceId);
  if (Array.isArray(fields.projectIds)) {
    for (const id of fields.projectIds) {
      if (typeof id === "string") assertProject(id);
    }
  }

  if (typeof fields.deploymentId === "string") {
    const db = await getDb();
    const target = await db
      .select({ projectId: schema.deployments.projectId })
      .from(schema.deployments)
      // Not only the owner's deployments: an organization role reaches other people's projects too.
      .where(eq(schema.deployments.id, fields.deploymentId))
      .get();
    // Some /deployments routes take a project id here, so an id that is no deployment's is checked as a project's.
    assertProject(target?.projectId ?? fields.deploymentId);
  }

  if (typeof fields.crashId === "string") {
    const db = await getDb();
    const target = await db
      .select({ projectId: schema.crashReports.projectId })
      .from(schema.crashReports)
      .where(eq(schema.crashReports.id, fields.crashId))
      .get();
    if (target && !allowedSet.has(target.projectId)) throw notFound("Crash report not found");
  }

  if (typeof fields.channelId === "string") {
    const db = await getDb();
    const target = await db
      .select({ projectId: schema.webhooks.projectId })
      .from(schema.webhooks)
      .where(eq(schema.webhooks.id, fields.channelId))
      .get();
    if (target?.projectId && !allowedSet.has(target.projectId)) throw notFound("Webhook not found");
  }

  if (typeof fields.domainId === "string") {
    const db = await getDb();
    const target = await db
      .select({ projectId: schema.domains.projectId })
      .from(schema.domains)
      .where(and(eq(schema.domains.id, fields.domainId), eq(schema.domains.userId, p.userId)))
      .get();
    if (target?.projectId && !allowedSet.has(target.projectId)) throw notFound("Domain not found");
    // A domain attached to no project is the account's, like one that is added without a project.
    if (write && target && !target.projectId && !fields.projectId && !fields.serviceId) assertAccountWideToken(p);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function filterRows(value: unknown, key: string, allowed: ReadonlySet<string>) {
  if (!Array.isArray(value)) return value;
  return value.filter((row) => !isRecord(row) || typeof row[key] !== "string" || allowed.has(row[key] as string));
}

/** Hide project-bearing collection rows from a project-scoped token. */
function filterProjectCollections(id: string, result: unknown, projectIds: readonly string[]): unknown {
  if (projectIds.length === 0 || !isRecord(result)) return result;
  const allowed = new Set(projectIds);

  if (id === "get_resource_overview" && Array.isArray(result.servers)) {
    return {
      ...result,
      servers: result.servers.map((server) =>
        isRecord(server) ? { ...server, projects: filterRows(server.projects, "projectId", allowed) } : server
      ),
    };
  }
  if (id === "get_container_inventory" && isRecord(result.inventory)) {
    return {
      ...result,
      inventory: {
        ...result.inventory,
        projects: filterRows(result.inventory.projects, "projectId", allowed),
        conflicts: filterRows(result.inventory.conflicts, "projectId", allowed),
      },
    };
  }
  return result;
}

export const NOT_FOUND_NOTE = "Returns 404 for an id that does not exist or belongs to someone else.";

// ----------------------------------------------------------- shared id inputs

export const projectIdInput = z.string().trim().min(1).max(100).describe("The project's id, from list_projects.");
export const deploymentIdInput = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .describe("The deployment's id, from list_deployments or a deploy call.");
export const serverIdInput = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .describe("The server's id, from list_servers (or a project's serverId).");
export const domainIdInput = z.string().trim().min(1).max(100).describe("The domain's id, from list_domains.");
export const envSetIdInput = z.string().trim().min(1).max(100).describe("The environment set's id, from list_env_sets.");

/** A true/false flag that works as a JSON boolean (MCP) and as ?flag=true (REST). */
export const flagInput = z.union([z.boolean(), z.enum(["true", "false"]).transform((v) => v === "true")]);

/** Maximum serialized size for any API response that contains log lines. */
export const MAX_LOG_RESPONSE_BYTES = 40 * 1024;

/**
 * Clip log text as needed so logs stay within the API response budget while
 * retaining every line's position and paging metadata.
 */
export function capLogResponse<T extends string | { message: string }, F extends Record<string, unknown>>(
  fields: F,
  lines: T[],
): F & { lines: T[]; truncated: boolean } {
  const messageOf = (line: T) => (typeof line === "string" ? line : (line as { message: string }).message);
  const withMessage = (line: T, message: string): T => {
    if (typeof line === "string") return message as T;
    return { ...(line as { message: string }), message } as T;
  };
  const response = (candidate: T[], truncated: boolean) => ({ ...fields, lines: candidate, truncated });
  const size = (candidate: T[], truncated: boolean) =>
    Buffer.byteLength(JSON.stringify(response(candidate, truncated)), "utf8");

  if (size(lines, false) <= MAX_LOG_RESPONSE_BYTES) {
    return response(lines, false);
  }

  let low = 0;
  let high = 1;
  let best = lines.map((line) => withMessage(line, ""));
  for (let attempt = 0; attempt < 24; attempt++) {
    const ratio = (low + high) / 2;
    const candidate = lines.map((line) => {
      const text = messageOf(line);
      return withMessage(line, text.slice(0, Math.floor(text.length * ratio)));
    });
    if (size(candidate, true) <= MAX_LOG_RESPONSE_BYTES) {
      best = candidate;
      low = ratio;
    } else {
      high = ratio;
    }
  }

  return response(best, true);
}
