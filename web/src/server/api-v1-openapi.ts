import { z } from "zod";
import { SCOPE_LABEL, SCOPES } from "@/server/api-tokens";
import { API_LIMITS, ENDPOINTS, type Endpoint } from "@/server/api-v1";
import { flagExtensions, operationFlags } from "@/server/api-v1-flags";

/**
 * The OpenAPI 3.1 document, generated from the same ENDPOINTS list that
 * serves the routes and the MCP tools. Nothing here is written by hand per endpoint.
 */

type Json = Record<string, unknown>;

const ERROR_TEXT: Record<number, string> = {
  400: "The request was invalid.",
  401: "Missing or invalid access token. The response has a WWW-Authenticate: Bearer header. Revoked, expired and unknown tokens look the same.",
  403: "The token lacks a required scope, or the account lacks permission for this action.",
  404: "No such item, or it belongs to someone else.",
  409: "The item is in a state that does not allow this.",
  413: "The request body or the file is too large.",
  503: "Too many terminals are open on the service right now.",
  429: "Too many requests. Wait the number of seconds in the Retry-After header.",
  502: "The container could not be reached.",
  504: "The container did not respond in time.",
};

const DESCRIPTION = `Manage your Egg projects from scripts and AI agents: read and change projects, deployments, environment variables, domains and settings; inspect saved jobs and their current systemd state; run saved jobs; and (with tightly limited permissions) use a terminal and files on the container.

Authenticate every request with a personal access token created in Account:
\`Authorization: Bearer egg_...\`. Browser sessions (cookies) are never accepted here. Each token has scopes; an endpoint needs the one listed on it.

Endpoint rate limits are shared across your tokens: ${API_LIMITS.read.limit} requests a minute for reads and ${API_LIMITS.write.limit} a minute for changes. SSH-intensive operations have a separate allowance of ${API_LIMITS.ssh.limit} a minute, and terminal keystrokes get ${API_LIMITS.input.limit} a minute. Tokens also have their own overall limits. Past a limit you get 429 with a Retry-After header.

Errors are always JSON: \`{ "error": { "code": "...", "message": "..." } }\`.

**Secrets are write-only.** Environment values marked secret, notification webhook URLs and token secrets are never returned. The get_env_vars endpoint returns values only when their flag is explicitly set to non-secret. A deploy hook URL is returned once, by the call that creates it.

**Tightly limited:** the terminal (\`terminal:use\`) and file changes (\`files:write\`) need the owner to have turned the matching switch on for the server, and a token that holds either expires within 7 days. The \`jobs:write\` scope manages named scheduled jobs and can start a saved command; there is no ad-hoc command endpoint, and tokens that hold it expire within 7 days. File changes only reach a project's \`shared/\` folder, never the live release.

**Deliberately not available to tokens:** removing leftovers on the container, container permission switches, account and session management, and token management. These stay with a signed-in browser. The same operations are exposed to AI agents over MCP at \`POST /api/mcp\`.`;

function schemaOf(zod: z.ZodType, io: "input" | "output", defs: Json): Json {
  const { $schema, $defs, ...rest } = z.toJSONSchema(zod, { io, target: "draft-2020-12", reused: "inline" }) as Json;
  void $schema;
  Object.assign(defs, $defs as Json | undefined);
  return rest;
}

/** Point `#/$defs/X` references at the OpenAPI components. */
function relink<T>(value: T): T {
  return JSON.parse(JSON.stringify(value).replaceAll("#/$defs/", "#/components/schemas/"));
}

function parameters(ep: Endpoint, defs: Json): Json[] {
  const make = (where: "path" | "query", shape: z.ZodRawShape) =>
    Object.entries(shape).map(([name, field]) => {
      const one = schemaOf(z.object({ [name]: field }), "input", defs);
      const props = one.properties as Record<string, Json>;
      const required = where === "path" || ((one.required as string[] | undefined) ?? []).includes(name);
      const { description, ...schema } = props[name];
      return { name, in: where, required, ...(description ? { description } : {}), schema };
    });
  return [...make("path", ep.pathParams), ...make("query", ep.query)];
}

/** Operations whose HTTP route does not speak JSON, so the registry's schemas do not describe the wire. */
const RAW_REQUEST_TYPE: Record<string, string> = { deploy_project_archive: "application/gzip" };
const RAW_RESPONSE_TYPE: Record<string, string> = { get_prometheus_metrics: "text/plain" };

function requestBody(ep: Endpoint, defs: Json): Json | undefined {
  const raw = RAW_REQUEST_TYPE[ep.id];
  if (raw) return { required: true, content: { [raw]: { schema: { type: "string", format: "binary" } } } };
  if (Object.keys(ep.body).length === 0) return undefined;
  const schema = schemaOf(z.object(ep.body).strict(), "input", defs);
  const required = ((schema.required as string[] | undefined) ?? []).length > 0;
  return { required, content: { "application/json": { schema } } };
}

function errorResponse(status: number) {
  const headers: Json = {};
  if (status === 401) headers["WWW-Authenticate"] = { schema: { type: "string", const: "Bearer" } };
  if (status === 429) headers["Retry-After"] = { description: "Seconds to wait.", schema: { type: "integer", minimum: 1 } };
  return {
    description: ERROR_TEXT[status] ?? "Error.",
    ...(Object.keys(headers).length ? { headers } : {}),
    content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
  };
}

/** The built document. `ENDPOINTS` is static, so it is built once and every request reuses it. */
let cached: Json | undefined;

export function buildOpenApi(): Json {
  if (cached !== undefined) return cached;
  const defs: Json = {};
  const paths: Record<string, Json> = {};

  for (const ep of ENDPOINTS) {
    const errors = [...new Set([...ep.errors, 401, 403, 429])].sort((a, b) => a - b);
    const body = requestBody(ep, defs);
    const params = parameters(ep, defs);
    const op: Json = {
      operationId: ep.id,
      tags: [ep.tag],
      summary: ep.summary,
      description: `${ep.description}\n\n${
        ep.scope ? `Requires the \`${ep.scope}\` scope.` : "Any valid token can call this; it needs no scope."
      } Counts toward the ${ep.bucket} rate limit.`,
      security: [{ bearerAuth: ep.scope ? [ep.scope] : [] }],
      ...flagExtensions(operationFlags(ep)),
      ...(params.length ? { parameters: params } : {}),
      ...(body ? { requestBody: body } : {}),
      responses: {
        [String(ep.status)]: {
          description: "Success.",
          content: { [RAW_RESPONSE_TYPE[ep.id] ?? "application/json"]: { schema: schemaOf(ep.response, "output", defs) } },
        },
        ...Object.fromEntries(errors.map((s) => [String(s), errorResponse(s)])),
      },
    };
    (paths[ep.path] ??= {})[ep.method.toLowerCase()] = op;
  }

  paths["/openapi.json"] = {
    get: {
      operationId: "get_openapi",
      tags: ["Meta"],
      summary: "This document",
      description: "The OpenAPI 3.1 description of this API. No token needed.",
      security: [],
      responses: { "200": { description: "The OpenAPI document.", content: { "application/json": { schema: { type: "object" } } } } },
    },
  };

  const doc: Json = {
    openapi: "3.1.0",
    info: { title: "Egg API", version: "1.0.0", description: DESCRIPTION },
    servers: [{ url: "/api/v1" }],
    tags: [...new Set(ENDPOINTS.map((e) => e.tag)), "Meta"].map((name) => ({ name })),
    security: [{ bearerAuth: [] }],
    paths,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: `A personal access token starting with egg_. Scopes: ${SCOPES.map((s) => `${s} (${SCOPE_LABEL[s]})`).join("; ")}.`,
        },
      },
      schemas: {
        Error: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message"],
              properties: { code: { type: "string" }, message: { type: "string" } },
            },
          },
        },
        ...(defs as Record<string, Json>),
      },
    },
  };
  cached = relink(doc);
  return cached;
}

/**
 * A trimmed description for agents with a small context window: one entry per
 * operation with its id, method, path, summary and parameters, plus the
 * `x-destructive` and `x-sensitive` flags where they apply. No schemas, no
 * descriptions, no bodies, no error tables. Built from the full document, so the
 * two cannot disagree on ids, parameters or flags. The full document is the reference.
 */
export function buildAgentSpec(): Json {
  const doc = buildOpenApi();
  const paths = doc.paths as Record<string, Record<string, Json>>;
  const operations: Json[] = [];
  for (const [path, methods] of Object.entries(paths)) {
    for (const [method, op] of Object.entries(methods)) {
      if (op.operationId === "get_openapi") continue;
      const flags = Object.fromEntries(Object.entries(op).filter(([key]) => key.startsWith("x-")));
      operations.push({
        operationId: op.operationId,
        method: method.toUpperCase(),
        path: `/api/v1${path}`,
        summary: op.summary,
        parameters: op.parameters ?? [],
        ...flags,
      });
    }
  }
  return {
    name: "egg-api",
    version: (doc.info as Json).version,
    auth: "Send Authorization: Bearer egg_... The full reference is at /api/v1/openapi.json.",
    operations,
  };
}
