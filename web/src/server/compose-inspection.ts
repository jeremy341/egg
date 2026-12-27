import { dockerComposeProjectName } from "@/server/deploy/remote";
import { SH_MARKER_HELPERS, isValidSlug, serverDiscriminator } from "@/server/deploy/layout";
import { HttpError } from "@/server/http";
import { withServerSession } from "@/server/servers";
import { shellQuote, SshError } from "@/server/ssh/connection";

type Server = Parameters<typeof withServerSession>[0];

const INSPECTION_TIMEOUT_MS = 20_000;
const INSPECTION_MAX_OUTPUT_BYTES = 192 * 1024;
const LOG_TIMEOUT_MS = 20_000;
const LOG_MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_CONTAINERS = 500;
const MAX_SERVICES = 1_000;
const MAX_LOG_LINE_LENGTH = 4_096;
const UUID_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const COMPOSE_SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

export type ComposeUnavailableReason =
  | "not_managed"
  | "not_deployed"
  | "compose_file_missing"
  | "docker_unavailable"
  | "compose_unavailable";

export type ComposeContainerState =
  | "running"
  | "exited"
  | "restarting"
  | "paused"
  | "created"
  | "removing"
  | "dead"
  | "unknown";

export type ComposeContainerHealth = "healthy" | "unhealthy" | "starting" | null;

export type ComposeContainerPort = {
  publishedPort: number;
  targetPort: number;
  protocol: "tcp" | "udp";
};

export type ComposeContainer = {
  /** Docker's returned name is untrusted and may be absent on older Compose versions. */
  name: string | null;
  /** A service key from the active, validated Egg Compose configuration. */
  service: string;
  state: ComposeContainerState;
  health: ComposeContainerHealth;
  exitCode: number | null;
  ports: ComposeContainerPort[];
};

export type ComposeProjectInspection =
  | { available: false; reason: ComposeUnavailableReason }
  | {
      available: true;
      project: string;
      checkedAt: string;
      services: string[];
      servicesTruncated: boolean;
      containers: ComposeContainer[];
      containersTruncated: boolean;
    };

export type ComposeWorkloadLogs =
  | { available: false; reason: ComposeUnavailableReason | "service_not_found" }
  | { available: true; lines: string[]; truncated: boolean };

type ComposeScriptStatus =
  | ComposeUnavailableReason
  | "compose_inspection_failed"
  | "service_not_found"
  | "ok";

function unavailableStatus(status: ComposeScriptStatus): ComposeUnavailableReason | null {
  switch (status) {
    case "not_managed":
    case "not_deployed":
    case "compose_file_missing":
    case "docker_unavailable":
    case "compose_unavailable":
      return status;
    default:
      return null;
  }
}

function scriptStatus(stdout: string): { status: ComposeScriptStatus; body: string } {
  const end = stdout.indexOf("\n");
  if (end < 0) throw upstreamError("The Compose inspection result was incomplete.");
  const first = stdout.slice(0, end).replace(/\r$/, "");
  const match = /^EGG_COMPOSE_STATUS\t([a-z_]+)$/.exec(first);
  if (!match) throw upstreamError("The Compose inspection result was incomplete.");

  const status = match[1] as ComposeScriptStatus;
  if (
    status !== "not_managed" &&
    status !== "not_deployed" &&
    status !== "compose_file_missing" &&
    status !== "docker_unavailable" &&
    status !== "compose_unavailable" &&
    status !== "compose_inspection_failed" &&
    status !== "service_not_found" &&
    status !== "ok"
  ) {
    throw upstreamError("The Compose inspection result was incomplete.");
  }
  return { status, body: stdout.slice(end + 1) };
}

function upstreamError(message: string, timeout = false): HttpError {
  return new HttpError(timeout ? 504 : 502, message, "upstream");
}

function sshUpstreamError(error: SshError, subject: string): HttpError {
  if (error.kind === "timeout") {
    return upstreamError("Timed out while reading " + subject + " from your container.", true);
  }
  return upstreamError("Could not read " + subject + " from your container.");
}

function composePrelude(serverId: string, slug: string): { project: string; script: string } {
  if (!isValidSlug(slug)) throw new HttpError(400, "The project slug is invalid.", "validation");

  const scope = serverDiscriminator(serverId);
  const project = dockerComposeProjectName(slug, scope);
  const script = [
    "set +e",
    "set -o pipefail",
    "slug=" + shellQuote(slug),
    "scope=" + shellQuote(scope),
    "project=" + shellQuote(project),
    'base="$HOME/.egg/"$slug',
    SH_MARKER_HELPERS,
    'finish() { printf "EGG_COMPOSE_STATUS\\t%s\\n" "$1"; exit 0; }',
    'if ! egg_dir_managed "$base" "$scope"; then finish not_managed; fi',
    'live=$(readlink -- "$base/current" 2>/dev/null || true)',
    'release=$(basename -- "$live" 2>/dev/null || true)',
    'if [[ ! "$release" =~ ' + UUID_PATTERN + ' ]] || [ "$live" != "$base/releases/$release" ]; then finish not_deployed; fi',
    'compose_file="$base/incoming/$release.compose.yaml"',
    '[ -f "$compose_file" ] && [ ! -L "$compose_file" ] || finish compose_file_missing',
    'command -v docker >/dev/null 2>&1 || finish docker_unavailable',
    'docker compose version >/dev/null 2>&1 || finish compose_unavailable',
  ].join("\n") + "\n";

  return { project, script };
}

function section(output: string, startMarker: string, endMarker: string): string {
  const lines = output.split(/\r?\n/);
  const start = lines.indexOf(startMarker);
  if (start < 0) throw upstreamError("The Compose inspection result was incomplete.");
  const end = lines.indexOf(endMarker, start + 1);
  if (end < 0) throw upstreamError("The Compose inspection result was incomplete.");
  return lines.slice(start + 1, end).join("\n");
}

function parseServiceNames(text: string): { services: string[]; truncated: boolean } {
  const names = [...new Set(
    text
      .split(/\r?\n/)
      .map((value) => value.trim())
      .filter((value) => COMPOSE_SERVICE_NAME.test(value))
  )];
  return { services: names.slice(0, MAX_SERVICES), truncated: names.length > MAX_SERVICES };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRows(text: string): Record<string, unknown>[] {
  if (!text.trim()) return [];
  try {
    const value: unknown = JSON.parse(text);
    if (Array.isArray(value)) return value.filter(isRecord);
    if (isRecord(value)) return [value];
  } catch {
    // Older Compose versions may print one JSON object per line.
  }

  const rows: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw upstreamError("The Compose container listing could not be parsed.");
    }
    if (isRecord(value)) rows.push(value);
  }
  return rows;
}

function field(row: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (key in row) return row[key];
  }
  return undefined;
}

function remoteText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const clean = value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim();
  return clean ? Array.from(clean).slice(0, maxLength).join("") : null;
}

function safePort(value: unknown): number | null {
  const number = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(number) && number >= 1 && number <= 65_535 ? number : null;
}

function parsePorts(value: unknown): ComposeContainerPort[] {
  if (!Array.isArray(value)) return [];
  const ports: ComposeContainerPort[] = [];
  for (const raw of value.slice(0, 20)) {
    if (!isRecord(raw)) continue;
    const publishedPort = safePort(field(raw, "PublishedPort", "publishedPort"));
    const targetPort = safePort(field(raw, "TargetPort", "targetPort"));
    const protocol = remoteText(field(raw, "Protocol", "protocol"), 8)?.toLowerCase();
    if (publishedPort === null || targetPort === null || (protocol !== "tcp" && protocol !== "udp")) continue;
    ports.push({ publishedPort, targetPort, protocol });
  }
  return ports;
}

function parseState(value: unknown): ComposeContainerState {
  const state = remoteText(value, 40)?.toLowerCase()?.split(/[\s(]/, 1)[0];
  switch (state) {
    case "running":
    case "exited":
    case "restarting":
    case "paused":
    case "created":
    case "removing":
    case "dead":
      return state;
    default:
      return "unknown";
  }
}

function parseHealth(value: unknown): ComposeContainerHealth {
  const health = remoteText(value, 30)?.toLowerCase();
  return health === "healthy" || health === "unhealthy" || health === "starting" ? health : null;
}

function parseExitCode(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : null;
  }
  return null;
}

function parseContainers(
  text: string,
  project: string,
  services: string[],
  mainService: string | null
): { containers: ComposeContainer[]; truncated: boolean } {
  const rows = parseJsonRows(text);
  const validServices = new Set(services);
  const containers: ComposeContainer[] = [];
  const truncated = rows.length > MAX_CONTAINERS;

  for (const row of rows.slice(0, MAX_CONTAINERS)) {
    const projectValue = remoteText(field(row, "Project", "project"), 128);
    if (projectValue && projectValue !== project) continue;

    const service = remoteText(field(row, "Service", "service"), 100);
    if (!service || !COMPOSE_SERVICE_NAME.test(service) || !validServices.has(service) || service === mainService) continue;

    containers.push({
      name: remoteText(field(row, "Name", "name"), 128),
      service,
      state: parseState(field(row, "State", "state")),
      health: parseHealth(field(row, "Health", "health")),
      exitCode: parseExitCode(field(row, "ExitCode", "exitCode")),
      ports: parsePorts(field(row, "Publishers", "publishers")),
    });
  }

  return { containers, truncated };
}

function parseInspectionOutput(
  stdout: string,
  project: string,
  mainService: string | null
): ComposeProjectInspection {
  const { status, body } = scriptStatus(stdout);
  const unavailable = unavailableStatus(status);
  if (unavailable) return { available: false, reason: unavailable };
  if (status !== "ok") throw upstreamError("Could not inspect the Compose project on your container.");

  const servicesResult = parseServiceNames(section(body, "EGG_COMPOSE_SERVICES_BEGIN", "EGG_COMPOSE_SERVICES_END"));
  const rawContainers = section(body, "EGG_COMPOSE_CONTAINERS_BEGIN", "EGG_COMPOSE_CONTAINERS_END");
  const parsedContainers = parseContainers(rawContainers, project, servicesResult.services, mainService);

  return {
    available: true,
    project,
    checkedAt: new Date().toISOString(),
    services: servicesResult.services,
    servicesTruncated: servicesResult.truncated,
    containers: parsedContainers.containers,
    containersTruncated: parsedContainers.truncated || servicesResult.truncated,
  };
}

function inspectionScript(serverId: string, slug: string): { project: string; script: string } {
  const prelude = composePrelude(serverId, slug);
  const dockerCompose = 'docker compose -p "$project" -f "$compose_file"';
  const script =
    prelude.script +
    'services=$(' + dockerCompose + ' config --services 2>/dev/null | head -c 65537) || finish compose_inspection_failed\n' +
    'service_bytes=$(printf "%s" "$services" | wc -c)\n' +
    '[ "$service_bytes" -lt 65536 ] || finish compose_inspection_failed\n' +
    'containers=$(' + dockerCompose + ' ps --all --format json 2>/dev/null | head -c 122881) || finish compose_inspection_failed\n' +
    'container_bytes=$(printf "%s" "$containers" | wc -c)\n' +
    '[ "$container_bytes" -lt 122880 ] || finish compose_inspection_failed\n' +
    'printf "EGG_COMPOSE_STATUS\\tok\\n"\n' +
    'printf "EGG_COMPOSE_SERVICES_BEGIN\\n%s\\nEGG_COMPOSE_SERVICES_END\\n" "$services"\n' +
    'printf "EGG_COMPOSE_CONTAINERS_BEGIN\\n%s\\nEGG_COMPOSE_CONTAINERS_END\\n" "$containers"\n';
  return { project: prelude.project, script };
}

function logsScript(serverId: string, slug: string, service: string, lines: number): { script: string } {
  if (!COMPOSE_SERVICE_NAME.test(service)) throw new HttpError(400, "The Compose service name is invalid.", "validation");
  const prelude = composePrelude(serverId, slug);
  const dockerCompose = 'docker compose -p "$project" -f "$compose_file"';
  const tail = Math.max(1, Math.min(200, Math.floor(lines)));
  const script =
    prelude.script +
    'services=$(' + dockerCompose + ' config --services 2>/dev/null | head -c 65537) || finish compose_inspection_failed\n' +
    'service_bytes=$(printf "%s" "$services" | wc -c)\n' +
    '[ "$service_bytes" -lt 65536 ] || finish compose_inspection_failed\n' +
    'if ! printf "%s\\n" "$services" | grep -Fxq -- ' + shellQuote(service) + '; then finish service_not_found; fi\n' +
    'printf "EGG_COMPOSE_STATUS\\tok\\n"\n' +
    'set +o pipefail >/dev/null 2>&1\n' +
    dockerCompose + ' logs --no-color --tail ' + shellQuote(String(tail)) + " " + shellQuote(service) +
    " 2>&1 | tail -c " + String(LOG_MAX_OUTPUT_BYTES) + "\n";
  return { script };
}

function sanitizeLogLines(text: string, maxLines: number): { lines: string[]; truncated: boolean } {
  const byteTruncated = Buffer.byteLength(text, "utf8") >= LOG_MAX_OUTPUT_BYTES;
  const rawLines = text.split(/\r?\n/);
  const lineTruncated = rawLines.length > maxLines + 1;
  // `tail -c` keeps the newest output, so a cut leaves a partial line at the start.
  if (byteTruncated && rawLines.filter((line) => line.length > 0).length > 1) rawLines.shift();
  const lines = rawLines
    .filter((line) => line.length > 0)
    .slice(-maxLines)
    .map((line) => {
      const clean = line
        .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
        .replace(/[\u0000-\u001f\u007f]/g, " ");
      return Array.from(clean).slice(0, MAX_LOG_LINE_LENGTH).join("");
    });
  return { lines, truncated: byteTruncated || lineTruncated };
}

/** Read one Egg-managed Compose project's active service and container listing. */
export async function inspectComposeProject(
  server: Server,
  slug: string,
  mainService: string | null
): Promise<ComposeProjectInspection> {
  const { project, script } = inspectionScript(server.id, slug);
  let result;
  try {
    result = await withServerSession(server, (session) =>
      session.script(script, { timeoutMs: INSPECTION_TIMEOUT_MS, maxOutputBytes: INSPECTION_MAX_OUTPUT_BYTES })
    );
  } catch (error) {
    if (error instanceof SshError) throw sshUpstreamError(error, "Compose status");
    throw error;
  }
  return parseInspectionOutput(result.stdout, project, mainService);
}

/** Read bounded logs for one service from the active Egg-managed Compose project. */
export async function readComposeWorkloadLogs(
  server: Server,
  slug: string,
  service: string,
  lines: number
): Promise<ComposeWorkloadLogs> {
  const { script } = logsScript(server.id, slug, service, lines);
  let result;
  try {
    result = await withServerSession(server, (session) =>
      session.script(script, { timeoutMs: LOG_TIMEOUT_MS, maxOutputBytes: LOG_MAX_OUTPUT_BYTES + 2_048 })
    );
  } catch (error) {
    if (error instanceof SshError) throw sshUpstreamError(error, "Compose logs");
    throw error;
  }

  const { status, body } = scriptStatus(result.stdout);
  const unavailable = unavailableStatus(status);
  if (unavailable) return { available: false, reason: unavailable };
  if (status === "service_not_found") return { available: false, reason: "service_not_found" };
  if (status !== "ok" || result.code !== 0) throw upstreamError("Could not read Compose logs from your container.");

  return { available: true, ...sanitizeLogLines(body, Math.max(1, Math.min(200, Math.floor(lines)))) };
}
