import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

// CLI group "use-claude-api". Orchard source files: use, claude, api.
// Each export is consumed by web/scripts/egg-cli.mjs. Owned by one child at a time.
const contextPath = (env) => env.EGG_CONTEXT_FILE || path.join(homedir(), ".egg", "context.json");

function readContext(file) {
  try {
    const context = JSON.parse(readFileSync(file, "utf8"));
    if (!context || typeof context !== "object" || Array.isArray(context)) return null;
    return Object.fromEntries(["project", "organization", "environment"].flatMap((key) =>
      typeof context[key] === "string" ? [[key, context[key]]] : []));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function writeContext(file, context) {
  const directory = path.dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(context, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

function parseQuery(value) {
  const separator = value.indexOf("=");
  if (separator < 1) throw new Error("--query must use key=value.");
  return [value.slice(0, separator), value.slice(separator + 1)];
}

export const commands = [
  { name: "use", args: ["project|org"], options: ["org", "env"], description: "Save a local default project, with optional organization and environment.", offline: true, runner: "use" },
  { name: "context show", args: [], options: [], description: "Show the saved local default scope.", offline: true, runner: "contextShow" },
  { name: "context clear", args: [], options: [], description: "Clear the saved local default scope.", offline: true, runner: "contextClear" },
  { name: "api", args: ["method", "path"], options: ["body", "query", "confirm"], description: "Call an Egg API path directly.", runner: "api" },
  { name: "api search", args: ["words"], variadic: true, options: [], description: "Find API operations whose id, summary, path, tag or description contains every word.", runner: "apiSearch" },
  { name: "api describe", args: ["operation-id"], options: [], description: "Show one API operation: method, path, scope, parameters, body fields and responses.", runner: "apiDescribe" },
];

// `api search` and `api describe` read the server's own OpenAPI document (GET /api/v1/openapi.json),
// the same one that generates the spec, so the answers never drift from the endpoints.
const OPERATION_METHODS = ["get", "post", "patch", "put", "delete"];
const SEARCH_WEIGHT = { id: 4, summary: 3, path: 2, tags: 2, description: 1 };
const SEARCH_LIMIT = 25;

/** Every operation in an OpenAPI document, one row each. `op` is the document's own object. */
export function listOperations(doc) {
  const rows = [];
  for (const [path, item] of Object.entries(doc?.paths ?? {})) {
    for (const [method, op] of Object.entries(item ?? {})) {
      if (!OPERATION_METHODS.includes(method) || !op || typeof op !== "object") continue;
      rows.push({
        operationId: String(op.operationId ?? ""),
        method: method.toUpperCase(),
        path,
        summary: String(op.summary ?? ""),
        tags: Array.isArray(op.tags) ? op.tags.map(String) : [],
        description: String(op.description ?? ""),
        op,
      });
    }
  }
  return rows;
}

/**
 * Operations whose text contains every word, best first. A match in the operation id or summary counts
 * for more than one in the long description, so "project limits" lists the limit endpoints at the top.
 */
export function searchOperations(doc, query) {
  const words = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const hits = [];
  for (const row of listOperations(doc)) {
    const fields = { id: row.operationId, summary: row.summary, path: row.path, tags: row.tags.join(" "), description: row.description };
    let score = 0;
    let everyWord = true;
    for (const word of words) {
      const best = Math.max(0, ...Object.entries(fields).map(([name, text]) => (text.toLowerCase().includes(word) ? SEARCH_WEIGHT[name] : 0)));
      if (best === 0) {
        everyWord = false;
        break;
      }
      score += best;
    }
    if (everyWord) hits.push({ ...row, score });
  }
  return hits.sort((a, b) => b.score - a.score || a.operationId.localeCompare(b.operationId));
}

export function findOperation(doc, operationId) {
  return listOperations(doc).find((row) => row.operationId === operationId) ?? null;
}

function publicRow(row) {
  return { operationId: row.operationId, method: row.method, path: row.path, summary: row.summary, tags: row.tags };
}

function typeOf(schema) {
  if (!schema || typeof schema !== "object") return "any";
  if (typeof schema.$ref === "string") return schema.$ref.split("/").at(-1);
  if (schema.type) return Array.isArray(schema.type) ? schema.type.join(" | ") : schema.type;
  if (Array.isArray(schema.anyOf)) return schema.anyOf.map(typeOf).join(" | ");
  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  return "any";
}

/** Plain text for one operation, for people reading a terminal. */
export function describeOperation(row) {
  const { op } = row;
  const scope = op.security?.[0]?.bearerAuth?.[0];
  const lines = [row.operationId, `${row.method} ${row.path}`, row.summary, ""];
  lines.push(`Scope: ${scope ?? "none (any valid token)"}`);
  const flags = ["destructive", "sensitive"].filter((name) => op[`x-${name}`] === true);
  if (flags.length > 0) lines.push(`Flags: ${flags.join(", ")}`);
  if (row.tags.length > 0) lines.push(`Tag: ${row.tags.join(", ")}`);
  if (row.description) lines.push("", row.description);

  const parameters = Array.isArray(op.parameters) ? op.parameters : [];
  if (parameters.length > 0) {
    lines.push("", "Parameters:");
    for (const p of parameters) {
      const detail = `${p.in}${p.required ? ", required" : ""}, ${typeOf(p.schema)}`;
      lines.push(`  ${p.name} (${detail})${p.description ? ` - ${p.description}` : ""}`);
    }
  }

  const body = op.requestBody?.content?.["application/json"]?.schema;
  if (body) {
    lines.push("", `Body${op.requestBody.required ? " (required)" : ""}, JSON fields:`);
    const required = Array.isArray(body.required) ? body.required : [];
    for (const [name, schema] of Object.entries(body.properties ?? {})) {
      lines.push(`  ${name} (${typeOf(schema)}${required.includes(name) ? ", required" : ""})${schema?.description ? ` - ${schema.description}` : ""}`);
    }
  }

  lines.push("", `Responses: ${Object.keys(op.responses ?? {}).sort().join(", ")}`);
  return `${lines.join("\n")}\n`;
}

export const optionTypes = {
  org: "value",
  env: "value",
  body: "value",
  query: "value",
  confirm: "value",
};

export const runners = {
  async use(_nest, [project], flags, out, deps) {
    const file = contextPath(deps.env ?? process.env);
    const context = {
      project,
      ...(flags.org ? { organization: flags.org } : {}),
      ...(flags.env ? { environment: flags.env } : {}),
    };
    writeContext(file, context);
    out(`Saved default project ${project}.\n`);
  },

  async contextShow(_nest, _args, flags, out, deps, _fail, kit) {
    const context = readContext(contextPath(deps.env ?? process.env));
    if (!context || Object.keys(context).length === 0) {
      out(flags.json ? kit.json({ message: "No default scope is saved." }) : "No default scope is saved.\n");
      return;
    }
    if (flags.json) out(kit.json(context));
    else {
      out(`Project: ${context.project ?? "-"}\nOrganization: ${context.organization ?? "-"}\nEnvironment: ${context.environment ?? "-"}\n`);
    }
  },

  async contextClear(_nest, _args, _flags, _out, deps) {
    try {
      unlinkSync(contextPath(deps.env ?? process.env));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  },

  async api(nest, [method, apiPath], flags, out, _deps, _fail, kit) {
    const verb = method.toUpperCase();
    if (!["GET", "POST", "PATCH", "PUT", "DELETE"].includes(verb)) {
      throw new kit.UsageError("API method must be GET, POST, PATCH, PUT or DELETE.");
    }
    if (!apiPath.startsWith("/") || apiPath.includes("?") || apiPath.includes("#")) {
      throw new kit.UsageError("API path must be an absolute path without a query string or fragment.");
    }

    const segments = apiPath.split("/").filter(Boolean);
    const resource = segments.at(-1);
    if (["POST", "PATCH", "PUT", "DELETE"].includes(verb) && (!resource || flags.confirm !== resource)) {
      throw new kit.UsageError(`egg api ${verb} ${apiPath} needs --confirm ${resource ?? "<final-path-segment>"}.`);
    }

    let body;
    if (flags.body) {
      try {
        body = JSON.parse(readFileSync(flags.body, "utf8"));
      } catch (error) {
        throw new kit.UsageError(`Could not read JSON body file: ${error.message}`);
      }
    }
    const query = flags.query ? Object.fromEntries([parseQuery(flags.query)]) : {};
    const response = await nest.rawRequest(verb, apiPath, query, body);
    out(kit.json(response));
  },

  async apiSearch(nest, [words], flags, out, _deps, _fail, kit) {
    const hits = searchOperations(await nest.rawRequest("GET", "/openapi.json"), words);
    if (flags.json) {
      out(kit.json({ operations: hits.map(publicRow), total: hits.length }));
      return;
    }
    if (hits.length === 0) {
      out(`No API operation matches "${words}". Try other words, or egg api describe <operation-id> if you know the id.\n`);
      return;
    }
    out(kit.table(["OPERATION", "METHOD", "PATH", "SUMMARY"], hits.slice(0, SEARCH_LIMIT).map((h) => [h.operationId, h.method, h.path, h.summary])));
    if (hits.length > SEARCH_LIMIT) out(`${hits.length - SEARCH_LIMIT} more. Add words to narrow the search, or use --json for all of them.\n`);
  },

  async apiDescribe(nest, [operationId], flags, out, _deps, _fail, kit) {
    const doc = await nest.rawRequest("GET", "/openapi.json");
    const row = findOperation(doc, operationId.trim());
    if (!row) {
      const near = searchOperations(doc, operationId.replaceAll("_", " ")).slice(0, 5).map((h) => h.operationId);
      throw new kit.UsageError(`No API operation named ${operationId}.${near.length > 0 ? ` Did you mean ${near.join(", ")}?` : ""} Find one with egg api search <words>.`);
    }
    if (flags.json) out(kit.json({ ...publicRow(row), scope: row.op.security?.[0]?.bearerAuth?.[0] ?? null, operation: row.op }));
    else out(describeOperation(row));
  },
};
