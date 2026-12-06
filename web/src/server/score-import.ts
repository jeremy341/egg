import { validateComposeSpec } from "@/server/deploy/docker-target";

type YamlValue = null | boolean | number | string | YamlValue[] | { [key: string]: YamlValue };
type YamlObject = { [key: string]: YamlValue };

export type ImportedComposeService = {
  image: string;
  expose?: number[];
  entrypoint?: string | string[];
  command?: string | string[];
};

export type ScoreImportResult = {
  compose: { services: Record<string, ImportedComposeService> };
  composeYaml: string;
  settings: {
    name: string;
    primaryService: string;
    primaryPort: number | null;
    listenPort: number | null;
    workloadKind: "web" | "worker";
    env: Record<string, string>;
  };
};

export class ScoreImportError extends Error {
  readonly errors: readonly string[];

  constructor(errors: string[]) {
    super(errors.join("; "));
    this.name = "ScoreImportError";
    this.errors = errors;
  }
}

const MAX_SCORE_BYTES = 64 * 1024;
const MAX_SCORE_LINES = 2_000;
const MAX_CONTAINERS = 50;
const MAX_ENV_VARS = 100;
const MAX_ENV_VALUE_LENGTH = 10_000;
const IMAGE_REF = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*(?::[0-9]+)?(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]*)?(?:@sha256:[a-f0-9]{64})?$/;
const COMPOSE_SERVICE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const SCORE_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_ENV = new Set(["PORT", "HOST", "PATH", "HOME", "EGG"]);

type SourceLine = { indent: number; text: string; number: number };
type ParserState = { lines: SourceLine[]; index: number };

function pathKey(path: string, key: string): string {
  return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function parseError(path: string, detail: string, line?: number): ScoreImportError {
  const where = path || "$";
  return new ScoreImportError([`${where}: ${detail}${line ? ` (line ${line})` : ""}`]);
}

function stripComment(line: string): string {
  let quote: "single" | "double" | null = null;
  let escaped = false;
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (quote === "double") {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quote = null;
      continue;
    }
    if (quote === "single") {
      if (character === "'" && line[index + 1] === "'") index++;
      else if (character === "'") quote = null;
      continue;
    }
    if (character === '"') quote = "double";
    else if (character === "'") quote = "single";
    else if (character === "#" && (index === 0 || /\s/.test(line[index - 1]))) return line.slice(0, index);
  }
  return line;
}

function splitPair(text: string): { key: string; value: string } | null {
  let quote: "single" | "double" | null = null;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quote === "double") {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quote = null;
      continue;
    }
    if (quote === "single") {
      if (character === "'" && text[index + 1] === "'") index++;
      else if (character === "'") quote = null;
      continue;
    }
    if (character === '"') quote = "double";
    else if (character === "'") quote = "single";
    else if (character === ":" && (index + 1 === text.length || /\s/.test(text[index + 1]))) {
      return { key: text.slice(0, index).trim(), value: text.slice(index + 1).trim() };
    }
  }
  return null;
}

function splitFlowItems(text: string, path: string): string[] {
  const items: string[] = [];
  let quote: "single" | "double" | null = null;
  let escaped = false;
  let square = 0;
  let curly = 0;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quote === "double") {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quote = null;
      continue;
    }
    if (quote === "single") {
      if (character === "'" && text[index + 1] === "'") index++;
      else if (character === "'") quote = null;
      continue;
    }
    if (character === '"') quote = "double";
    else if (character === "'") quote = "single";
    else if (character === "[") square++;
    else if (character === "]") square--;
    else if (character === "{") curly++;
    else if (character === "}") curly--;
    else if (character === "," && square === 0 && curly === 0) {
      const item = text.slice(start, index).trim();
      if (!item) throw parseError(path, "empty item in flow collection");
      items.push(item);
      start = index + 1;
    }
    if (square < 0 || curly < 0) throw parseError(path, "malformed flow collection");
  }
  if (quote !== null || square !== 0 || curly !== 0) throw parseError(path, "malformed flow collection");
  const last = text.slice(start).trim();
  if (last) items.push(last);
  else if (items.length > 0) throw parseError(path, "empty item in flow collection");
  return items;
}

function parseScalar(text: string, path: string, line: number): YamlValue {
  const value = text.trim();
  if (value === "") return null;
  if (value === "|" || value === ">" || value.startsWith("!")) {
    throw parseError(path, "block scalars and YAML tags are not supported", line);
  }
  if (value.startsWith("&") || value.startsWith("*") || value === "<<") {
    throw parseError(path, "YAML anchors, aliases, and merge keys are not supported", line);
  }
  if (value.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed !== "string") throw new Error("not a string");
      return parsed;
    } catch {
      throw parseError(path, "invalid double-quoted string", line);
    }
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) throw parseError(path, "invalid single-quoted string", line);
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith("[") || value.startsWith("{")) {
    const isArray = value.startsWith("[");
    const close = isArray ? "]" : "}";
    if (!value.endsWith(close)) throw parseError(path, "malformed flow collection", line);
    const body = value.slice(1, -1).trim();
    if (!body) return isArray ? [] : {};
    const items = splitFlowItems(body, path);
    if (isArray) return items.map((item, index) => parseScalar(item, `${path}[${index}]`, line));
    const result: YamlObject = {};
    for (const item of items) {
      const pair = splitPair(item);
      if (!pair || !pair.key) throw parseError(path, "flow mappings need key/value pairs", line);
      const keyValue = parseScalar(pair.key, path, line);
      if (typeof keyValue !== "string") throw parseError(path, "mapping keys must be strings", line);
      const childPath = pathKey(path, keyValue);
      if (Object.hasOwn(result, keyValue)) throw parseError(childPath, "duplicate mapping key", line);
      result[keyValue] = parseScalar(pair.value, childPath, line);
    }
    return result;
  }
  if (value === "null" || value === "Null" || value === "NULL" || value === "~") return null;
  if (value === "true" || value === "True" || value === "TRUE") return true;
  if (value === "false" || value === "False" || value === "FALSE") return false;
  if (/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value)) {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return value;
}

function parseEntryValue(value: string, path: string, indent: number, state: ParserState, line: number, depth: number): YamlValue {
  if (value !== "") return parseScalar(value, path, line);
  const next = state.lines[state.index];
  if (next && next.indent > indent) return parseBlock(next.indent, path, state, depth + 1);
  return null;
}

function parseMapping(indent: number, path: string, state: ParserState, depth: number): YamlObject {
  const result: YamlObject = {};
  while (state.index < state.lines.length) {
    const line = state.lines[state.index];
    if (line.indent < indent) break;
    if (line.indent > indent) throw parseError(path, "unexpected indentation", line.number);
    if (line.text === "-" || line.text.startsWith("- ")) break;
    const pair = splitPair(line.text);
    if (!pair || !pair.key) throw parseError(path, "expected a mapping key followed by ':'", line.number);
    const keyValue = parseScalar(pair.key, path, line.number);
    if (typeof keyValue !== "string") throw parseError(path, "mapping keys must be strings", line.number);
    if (keyValue === "<<") throw parseError(path, "YAML merge keys are not supported", line.number);
    const childPath = pathKey(path, keyValue);
    if (Object.hasOwn(result, keyValue)) throw parseError(childPath, "duplicate mapping key", line.number);
    state.index++;
    result[keyValue] = parseEntryValue(pair.value, childPath, indent, state, line.number, depth);
  }
  return result;
}

function parseSequence(indent: number, path: string, state: ParserState, depth: number): YamlValue[] {
  const result: YamlValue[] = [];
  while (state.index < state.lines.length) {
    const line = state.lines[state.index];
    if (line.indent < indent) break;
    if (line.indent > indent) throw parseError(path, "unexpected indentation", line.number);
    if (line.text !== "-" && !line.text.startsWith("- ")) break;
    const itemPath = `${path}[${result.length}]`;
    const rest = line.text.slice(1).trim();
    state.index++;
    if (rest === "") {
      const next = state.lines[state.index];
      if (!next || next.indent <= indent) result.push(null);
      else result.push(parseBlock(next.indent, itemPath, state, depth + 1));
      continue;
    }
    const pair = splitPair(rest);
    if (!pair || !pair.key) {
      result.push(parseScalar(rest, itemPath, line.number));
      continue;
    }
    const object: YamlObject = {};
    const keyValue = parseScalar(pair.key, itemPath, line.number);
    if (typeof keyValue !== "string") throw parseError(itemPath, "mapping keys must be strings", line.number);
    const childPath = pathKey(itemPath, keyValue);
    object[keyValue] = parseEntryValue(pair.value, childPath, indent + 2, state, line.number, depth);
    const continuation = state.lines[state.index];
    if (continuation && continuation.indent > indent) {
      if (continuation.indent < indent + 2) throw parseError(itemPath, "sequence mapping items must indent by two spaces", continuation.number);
      const remainder = parseBlock(continuation.indent, itemPath, state, depth + 1);
      if (!isObject(remainder)) throw parseError(itemPath, "sequence mapping items must contain fields", continuation.number);
      for (const [key, value] of Object.entries(remainder)) {
        const duplicatePath = pathKey(itemPath, key);
        if (Object.hasOwn(object, key)) throw parseError(duplicatePath, "duplicate mapping key", continuation.number);
        object[key] = value;
      }
    }
    result.push(object);
  }
  return result;
}

function parseBlock(indent: number, path: string, state: ParserState, depth = 0): YamlValue {
  if (depth > 20) {
    const line = state.lines[state.index];
    throw parseError(path, "maximum YAML nesting depth is 20", line?.number);
  }
  const line = state.lines[state.index];
  if (!line) return {};
  if (line.indent !== indent) throw parseError(path, "unexpected indentation", line.number);
  if (line.text === "-" || line.text.startsWith("- ")) return parseSequence(indent, path, state, depth);
  return parseMapping(indent, path, state, depth);
}

/** Parse the deliberately small, safe block/flow YAML subset used by Score imports. */
function parseYamlSubset(source: string): YamlValue {
  if (new TextEncoder().encode(source).byteLength > MAX_SCORE_BYTES) {
    throw parseError("$", `Score content is larger than ${MAX_SCORE_BYTES} bytes`);
  }
  if (source.includes("\0")) throw parseError("$", "NUL bytes are not supported");
  const sourceLines = source.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (sourceLines.length > MAX_SCORE_LINES) throw parseError("$", `Score content has more than ${MAX_SCORE_LINES} lines`);
  const lines: SourceLine[] = [];
  for (let index = 0; index < sourceLines.length; index++) {
    const raw = sourceLines[index];
    if (/\t/.test(raw)) throw parseError("$", "tabs are not supported for YAML indentation", index + 1);
    const uncommented = stripComment(raw).trimEnd();
    if (!uncommented.trim()) continue;
    const indent = uncommented.length - uncommented.trimStart().length;
    const text = uncommented.slice(indent);
    if (text === "---" || text === "...") throw parseError("$", "multiple YAML documents are not supported", index + 1);
    lines.push({ indent, text, number: index + 1 });
  }
  if (lines.length === 0) throw parseError("$", "Score content is empty");
  if (lines[0].indent !== 0) throw parseError("$", "the root mapping must start at column 1", lines[0].number);
  const state: ParserState = { lines, index: 0 };
  const parsed = parseBlock(0, "$", state);
  if (state.index !== lines.length) {
    const line = lines[state.index];
    throw parseError("$", "unexpected indentation or unsupported YAML syntax", line.number);
  }
  return parsed;
}

function isObject(value: unknown): value is YamlObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function issue(issues: string[], path: string, detail: string) {
  issues.push(`${path || "$"}: ${detail}`);
}

function objectAt(value: YamlValue | undefined, path: string, issues: string[], required = false): YamlObject | null {
  if (value === undefined && !required) return null;
  if (!isObject(value)) {
    issue(issues, path, "must be a mapping");
    return null;
  }
  return value;
}

function rejectUnknown(object: YamlObject, allowed: string[], path: string, issues: string[]) {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(object)) {
    if (!allowedSet.has(key)) issue(issues, pathKey(path, key), "is not supported by Egg's Score import");
  }
}

function requiredString(value: YamlValue | undefined, path: string, issues: string[]): string | null {
  if (typeof value !== "string" || value.trim() === "") {
    issue(issues, path, "must be a non-empty string");
    return null;
  }
  return value.trim();
}

function portNumber(value: YamlValue | undefined, path: string, issues: string[]): number | null {
  const parsed = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    issue(issues, path, "must be an integer from 1 to 65535");
    return null;
  }
  return parsed;
}

type PortSpec = { port: number; targetPort: number; path: string; targetPath: string };

function parsePortSpec(value: YamlValue, path: string, issues: string[]): PortSpec | null {
  if (typeof value === "number" || typeof value === "string") {
    const port = portNumber(value, path, issues);
    return port === null ? null : { port, targetPort: port, path, targetPath: path };
  }
  const object = objectAt(value, path, issues, true);
  if (!object) return null;
  rejectUnknown(object, ["port", "targetPort", "protocol"], path, issues);
  const port = portNumber(object.port, pathKey(path, "port"), issues);
  const targetPort = object.targetPort === undefined
    ? port
    : portNumber(object.targetPort, pathKey(path, "targetPort"), issues);
  if (object.protocol !== undefined && object.protocol !== "TCP" && object.protocol !== "tcp") {
    issue(issues, pathKey(path, "protocol"), "must be TCP; Egg does not publish UDP ports");
  }
  if (port === null || targetPort === null) return null;
  return {
    port,
    targetPort,
    path,
    targetPath: object.targetPort === undefined ? pathKey(path, "port") : pathKey(path, "targetPort"),
  };
}

function portSpecs(value: YamlValue | undefined, path: string, issues: string[]): PortSpec[] {
  if (value === undefined || value === null) return [];
  const entries: [string, YamlValue][] = Array.isArray(value)
    ? value.map((port, index) => [`[${index}]`, port])
    : isObject(value)
      ? Object.entries(value)
      : [["", value]];
  return entries.flatMap(([key, entry]) => {
    const entryPath = key.startsWith("[") ? `${path}${key}` : key ? pathKey(path, key) : path;
    const spec = parsePortSpec(entry, entryPath, issues);
    return spec ? [spec] : [];
  });
}

function commandValue(value: YamlValue | undefined, path: string, issues: string[]): string | string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value) && value.every((part) => typeof part === "string")) return value as string[];
  issue(issues, path, "must be a list of strings, as required by Score v1b1");
  return undefined;
}

function containerEntries(value: YamlValue | undefined, issues: string[]): Array<{ name: string; path: string; data: YamlObject }> {
  if (isObject(value)) {
    const entries = Object.entries(value).map(([name, data]) => ({ name, path: pathKey("containers", name), data }));
    for (const entry of entries) {
      if (!COMPOSE_SERVICE.test(entry.name)) issue(issues, entry.path, "must be a valid Egg Compose service name");
      if (!SCORE_LABEL.test(entry.name)) issue(issues, entry.path, "must be a valid Score container name");
      if (!isObject(entry.data)) issue(issues, entry.path, "must be a mapping");
    }
    return entries.filter((entry) => isObject(entry.data)).map((entry) => ({ ...entry, data: entry.data as YamlObject }));
  }
  if (Array.isArray(value)) {
    const entries: Array<{ name: string; path: string; data: YamlObject }> = [];
    value.forEach((item, index) => {
      const path = `containers[${index}]`;
      if (!isObject(item)) {
        issue(issues, path, "must be a mapping with a name and image");
        return;
      }
      const name = requiredString(item.name, `${path}.name`, issues);
      if (name !== null) {
        if (!COMPOSE_SERVICE.test(name)) issue(issues, `${path}.name`, "must be a valid Egg Compose service name");
        if (!SCORE_LABEL.test(name)) issue(issues, `${path}.name`, "must be a valid Score container name");
        entries.push({ name, path, data: item });
      }
    });
    return entries;
  }
  issue(issues, "containers", "must be a mapping or list of named containers");
  return [];
}

function variablesFor(container: YamlObject, path: string, issues: string[]): Record<string, string> {
  const hasVariables = Object.hasOwn(container, "variables");
  const hasEnv = Object.hasOwn(container, "env");
  if (hasVariables && hasEnv) issue(issues, pathKey(path, "env"), "cannot be combined with variables");
  const field = hasVariables ? "variables" : "env";
  const raw = container[field];
  if (raw === undefined || raw === null) return {};
  const env = objectAt(raw, pathKey(path, field), issues, true);
  if (!env) return {};
  const entries = Object.entries(env);
  if (entries.length > MAX_ENV_VARS) issue(issues, pathKey(path, field), `can contain at most ${MAX_ENV_VARS} variables`);
  const result: Record<string, string> = {};
  for (const [key, value] of entries) {
    const variablePath = pathKey(pathKey(path, field), key);
    if (!ENV_KEY.test(key)) issue(issues, variablePath, "is not a valid Egg variable name");
    if (RESERVED_ENV.has(key.toUpperCase())) issue(issues, variablePath, "is set by Egg and cannot be imported");
    if (typeof value !== "string") {
      issue(issues, variablePath, "must be a string literal");
      continue;
    }
    const text = value;
    if (text.length > MAX_ENV_VALUE_LENGTH) issue(issues, variablePath, `must be no longer than ${MAX_ENV_VALUE_LENGTH} characters`);
    if (/\$\{\s*(?:resources\.|\{\{?)/i.test(text) || /\$\{[^}]+\}/.test(text)) {
      issue(issues, variablePath, "Score references and variable interpolation are not supported; provide a literal value");
    }
    result[key] = text;
  }
  return result;
}

function formatYamlScalar(value: string | number | boolean | null): string {
  return typeof value === "string" ? JSON.stringify(value) : value === null ? "null" : String(value);
}

function renderCompose(compose: { services: Record<string, ImportedComposeService> }): string {
  const lines = ["services:"];
  for (const [name, service] of Object.entries(compose.services)) {
    lines.push(`  ${name}:`);
    lines.push(`    image: ${formatYamlScalar(service.image)}`);
    if (service.expose?.length) {
      lines.push("    expose:");
      for (const port of service.expose) lines.push(`      - ${formatYamlScalar(port)}`);
    }
    for (const field of ["entrypoint", "command"] as const) {
      const value = service[field];
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        if (value.length === 0) lines.push(`    ${field}: []`);
        else {
          lines.push(`    ${field}:`);
          for (const part of value) lines.push(`      - ${formatYamlScalar(part)}`);
        }
      } else {
        lines.push(`    ${field}: ${formatYamlScalar(value)}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

/** Translate the Score v1b1 fields Egg can represent into its validated Compose subset. */
export function translateScoreYaml(source: string): ScoreImportResult {
  const parsed = parseYamlSubset(source);
  const issues: string[] = [];
  const root = objectAt(parsed, "$", issues, true);
  if (!root) throw new ScoreImportError(issues);
  rejectUnknown(root, ["apiVersion", "kind", "metadata", "containers", "service", "frontend", "resources", "routes"], "$", issues);

  if (root.apiVersion !== "score.dev/v1b1") issue(issues, "apiVersion", "must be score.dev/v1b1");
  if (root.kind !== undefined && root.kind !== "Score" && root.kind !== "Workload") {
    issue(issues, "kind", "must be Score or Workload when supplied");
  }

  const metadata = objectAt(root.metadata, "metadata", issues, true);
  let name = "";
  if (metadata) {
    rejectUnknown(metadata, ["name", "annotations"], "metadata", issues);
    const parsedName = requiredString(metadata.name, "metadata.name", issues);
    if (parsedName !== null) {
      name = parsedName;
      if (!SCORE_LABEL.test(name)) issue(issues, "metadata.name", "must be a valid Score v1b1 name with lowercase letters, digits, or hyphens");
      if (name.length > 60) issue(issues, "metadata.name", "must be no longer than 60 characters for an Egg project");
    }
    if (metadata.annotations !== undefined && metadata.annotations !== null) {
      const annotations = objectAt(metadata.annotations, "metadata.annotations", issues, true);
      if (annotations) for (const key of Object.keys(annotations)) {
        issue(issues, pathKey("metadata.annotations", key), "annotations are not imported; domains and replicas need separate Egg support");
      }
    }
  }

  const rawContainers = root.containers;
  const entries = containerEntries(rawContainers, issues);
  if (entries.length === 0) issue(issues, "containers", "must contain at least one container");
  if (entries.length > MAX_CONTAINERS) issue(issues, "containers", `can contain at most ${MAX_CONTAINERS} containers`);
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.name)) issue(issues, `${entry.path}.name`, "duplicates another container name");
    seen.add(entry.name);
  }

  const resources = root.resources;
  if (resources !== undefined && resources !== null) {
    const resourceMap = objectAt(resources, "resources", issues, true);
    if (resourceMap) for (const key of Object.keys(resourceMap)) {
      issue(issues, pathKey("resources", key), "Score resources are not imported; Egg has no database or resource binding model");
    }
  }
  if (Array.isArray(root.routes) && root.routes.length > 0) issue(issues, "routes[0]", "routes need domain routing, which Egg does not provide for Score imports");
  else if (root.routes !== undefined && !Array.isArray(root.routes) && root.routes !== null) {
    issue(issues, "routes", "must be a list; Egg does not import Score routes");
  }

  const service = objectAt(root.service, "service", issues);
  let servicePorts: PortSpec[] = [];
  if (service) {
    rejectUnknown(service, ["ports"], "service", issues);
    const portMap = objectAt(service.ports, "service.ports", issues);
    if (service.ports !== undefined && service.ports !== null && portMap) {
      servicePorts = portSpecs(portMap, "service.ports", issues);
      if (servicePorts.length > 1) issue(issues, "service.ports", "Egg maps one primary port per project");
      for (const portName of Object.keys(portMap)) {
        if (!SCORE_LABEL.test(portName)) issue(issues, pathKey("service.ports", portName), "must be a valid Score service port name");
      }
    } else if (service.ports !== undefined && service.ports !== null && !portMap) {
      // objectAt() above already reports the field path.
    }
  }

  const frontend = objectAt(root.frontend, "frontend", issues);
  let frontendPorts: PortSpec[] = [];
  if (frontend) {
    rejectUnknown(frontend, ["hosts", "ports", "routes"], "frontend", issues);
    if (frontend.hosts !== undefined && frontend.hosts !== null) {
      const hosts = Array.isArray(frontend.hosts) ? frontend.hosts : [frontend.hosts];
      if (hosts.length > 0) issue(issues, Array.isArray(frontend.hosts) ? "frontend.hosts[0]" : "frontend.hosts", "custom hosts need domain routing, which Egg does not provide");
    }
    if (frontend.routes !== undefined && frontend.routes !== null) {
      const routes = Array.isArray(frontend.routes) ? frontend.routes : [frontend.routes];
      if (routes.length > 0) issue(issues, Array.isArray(frontend.routes) ? "frontend.routes[0]" : "frontend.routes", "routes need domain routing, which Egg does not provide");
    }
    frontendPorts = portSpecs(frontend.ports, "frontend.ports", issues);
    if (frontendPorts.length > 1) issue(issues, "frontend.ports", "Egg maps one primary port per project");
  }

  let primaryPort: number | null = null;
  let listenPort: number | null = null;
  const compose: { services: Record<string, ImportedComposeService> } = { services: {} };
  const env: Record<string, string> = {};
  const primary = entries[0];
  const servicePort = servicePorts[0];
  const frontendPort = frontendPorts[0];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const data = entry.data;
    rejectUnknown(
      data,
      entry.path.startsWith("containers[")
        ? ["name", "image", "ports", "variables", "env", "command", "args"]
        : ["image", "ports", "variables", "env", "command", "args"],
      entry.path,
      issues
    );
    const image = requiredString(data.image, `${entry.path}.image`, issues);
    if (image !== null && !IMAGE_REF.test(image)) {
      issue(issues, `${entry.path}.image`, "must be a prebuilt Docker image reference supported by Egg; local builds such as '.' are not supported");
    }
    const main = index === 0;
    const portList = portSpecs(data.ports, `${entry.path}.ports`, issues);
    for (const port of portList) {
      if (port.port !== port.targetPort) {
        issue(issues, port.targetPath, "container ports cannot remap ports; use service.ports for Egg's host-to-container mapping");
      }
    }
    if (main) {
      if (portList.length > 1) issue(issues, `${entry.path}.ports`, "Egg maps one primary port per project");
      if (data.command !== undefined && data.command !== null) issue(issues, `${entry.path}.command`, "Egg's primary Docker runner does not apply Compose entrypoint overrides");
      if (data.args !== undefined && data.args !== null) issue(issues, `${entry.path}.args`, "Egg's primary Docker runner does not apply Compose command overrides");
      Object.assign(env, variablesFor(data, entry.path, issues));
      const containerPort = portList[0];
      if (servicePort && containerPort && servicePort.targetPort !== containerPort.targetPort) {
        issue(issues, containerPort.targetPath, "must match service.ports.targetPort for Egg's primary service");
      }
      if (servicePort && frontendPort && servicePort.targetPort !== frontendPort.targetPort) {
        issue(issues, frontendPort.targetPath, "must match service.ports.targetPort");
      }
      if (containerPort && frontendPort && containerPort.targetPort !== frontendPort.targetPort) {
        issue(issues, frontendPort.targetPath, "must match containers[0].ports");
      }
      if (servicePort && frontendPort && servicePort.port !== frontendPort.port) {
        issue(issues, pathKey(frontendPort.path, "port"), "must match service.ports.port");
      }
      primaryPort = servicePort?.targetPort ?? containerPort?.targetPort ?? frontendPort?.targetPort ?? null;
      listenPort = servicePort?.port ?? frontendPort?.port ?? null;
      const containerPortSource = servicePort?.targetPath ?? containerPort?.targetPath ?? frontendPort?.targetPath;
      if (primaryPort !== null && (primaryPort < 1_024 || (primaryPort >= 20_000 && primaryPort <= 29_999))) {
        issue(issues, containerPortSource ?? `${entry.path}.ports`, "must be an Egg container port from 1024 to 65535 outside the reserved preview range");
      }
      const listenPortSource = servicePort ? pathKey(servicePort.path, "port") : frontendPort ? pathKey(frontendPort.path, "port") : null;
      if (listenPort !== null && (listenPort < 1_024 || (listenPort >= 20_000 && listenPort <= 29_999))) {
        issue(issues, listenPortSource ?? "service.ports", "must be an Egg project port from 1024 to 65535 outside the reserved preview range");
      }
      compose.services[entry.name] = {
        ...(image === null ? { image: "egg-invalid-image" } : { image }),
        ...(primaryPort === null ? {} : { expose: [primaryPort] }),
      };
    } else {
      const rawEnv = data.variables !== undefined ? "variables" : data.env !== undefined ? "env" : null;
      if (rawEnv !== null) issue(issues, pathKey(entry.path, rawEnv), "auxiliary Compose environment values cannot be stored as Egg project variables");
      const command = commandValue(data.command, `${entry.path}.command`, issues);
      const args = commandValue(data.args, `${entry.path}.args`, issues);
      compose.services[entry.name] = {
        ...(image === null ? { image: "egg-invalid-image" } : { image }),
        ...(portList.length ? { expose: portList.map((port) => port.targetPort) } : {}),
        ...(command === undefined ? {} : { entrypoint: command }),
        ...(args === undefined ? {} : { command: args }),
      };
    }
  }

  if (issues.length > 0) throw new ScoreImportError(issues);
  const composeYaml = renderCompose(compose);
  const roundTrippedCompose = parseYamlSubset(composeYaml);
  const composeErrors = validateComposeSpec(roundTrippedCompose);
  if (composeErrors.length > 0) {
    throw new ScoreImportError(composeErrors.map((error) => `$compose: generated document failed Egg validation: ${error}`));
  }
  return {
    compose,
    composeYaml,
    settings: {
      name,
      primaryService: primary?.name ?? "",
      primaryPort,
      listenPort,
      workloadKind: primaryPort === null ? "worker" : "web",
      env,
    },
  };
}
