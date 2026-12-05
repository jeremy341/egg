/** Docker target contracts only. This module does not access a Docker daemon. */
export type DockerMode = "dockerfile" | "compose";
export type Capability = boolean | null;
export interface DockerCapabilities {
  engine: Capability;
  compose: Capability;
  nesting: Capability;
  cgroupLimits: Capability;
  disk: Capability;
  portMapping: Capability;
}
export interface DockerRelease { kind: DockerMode; releaseId: string }

/** Implementations execute on the target, never through a control-plane socket.
 * prepare and check must leave the active release and its data untouched.
 * activate must atomically route traffic to the healthy candidate, or restore the
 * previous route before reporting failure. An ambiguous failure requires reconciliation.
 * discard removes only candidate resources and must never remove persistent data.
 */
export interface DockerTarget {
  preflight(release: DockerRelease): Promise<DockerCapabilities>;
  prepare(release: DockerRelease): Promise<void>;
  check(release: DockerRelease): Promise<boolean>;
  activate(release: DockerRelease): Promise<void>;
  discard(releaseId: string): Promise<void>;
}

export function checkDockerCapabilities(c: DockerCapabilities, mode: DockerMode): string[] {
  const required: [keyof DockerCapabilities, string][] = [
    ["engine", "Docker engine"], ["nesting", "Nesting"], ["cgroupLimits", "Cgroup limits"],
    ["disk", "Disk capacity"], ["portMapping", "Port mapping"],
  ];
  if (mode === "compose") required.push(["compose", "Compose"]);
  return required.filter(([key]) => c[key] !== true).map(([, label]) => `${label} is unavailable or unverified`);
}

export async function deployDockerRelease(target: DockerTarget, release: DockerRelease): Promise<void> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(release.releaseId)) throw new Error("Invalid release id");
  const errors = checkDockerCapabilities(await target.preflight(release), release.kind);
  if (errors.length) throw new Error(errors.join("; "));
  try {
    await target.prepare(release);
    if (!(await target.check(release))) throw new Error("Candidate health check failed");
  } catch (error) {
    try { await target.discard(release.releaseId); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Candidate failed and cleanup failed");
    }
    throw error;
  }
  // Do not discard after an activation error: its outcome may be unknown.
  await target.activate(release);
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const name = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
/** An image reference Docker itself resolved: repository, optional registry port and tag/digest. */
const IMAGE_REF = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*(?::[0-9]+)?(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]*)?(?:@sha256:[a-f0-9]{64})?$/;
/** A Docker ARG name, the same shape Egg already requires of variable names. */
const BUILD_ARG_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The `--target` and `--build-arg` flags of a Dockerfile build, in a fixed
 * order, dropping anything that would not survive into the real command. No
 * value is ever part of these flags: each build argument's value rides the
 * build variables file the capped build script loads before Docker runs, so
 * `--build-arg KEY` (no value) inherits it and neither the echoed command nor
 * the log ever carries the value.
 */
export function dockerfileBuildFlags(o: {
  targetStage?: string | null;
  buildArgNames?: string[] | null;
}): string[] {
  const flags: string[] = [];
  if (o.targetStage && name.test(o.targetStage)) flags.push("--target", o.targetStage);
  for (const key of [...new Set(o.buildArgNames ?? [])].sort()) {
    if (BUILD_ARG_NAME.test(key)) flags.push("--build-arg", key);
  }
  return flags;
}

/**
 * The ARG names stored for a project: its build-arguments JSON blob with each
 * value sealed, so only the names are usable here. Anything malformed yields
 * no names rather than a guess.
 */
export function buildArgNames(blob: unknown): string[] {
  let args: unknown = blob;
  if (typeof blob === "string") {
    const text = blob.trim();
    if (!text) return [];
    try {
      args = JSON.parse(text);
    } catch {
      return [];
    }
  }
  if (!record(args)) return [];
  return Object.keys(args)
    .filter((key) => BUILD_ARG_NAME.test(key))
    .sort();
}

export type ComposeMount = { volume: string; target: string; readOnly: boolean };

/**
 * The one parse of a Compose volume entry, shared by validation and rendering,
 * so a mount can never validate as one thing and deploy as another. Short
 * syntax only: a volume by name at an absolute container path, with an
 * optional :ro. Anything else — extra segments, syntactic binds, `.` parts —
 * is invalid.
 */
export function parseComposeMount(mount: unknown): ComposeMount | null {
  if (typeof mount === "string") {
    const parts = mount.split(":");
    if (parts.length < 2 || parts.length > 3) return null;
    const [volume, target, mode] = parts.length === 3 ? parts : [...parts, ""];
    if (mode !== undefined && mode !== "" && mode !== "ro") return null;
    if (!name.test(volume)) return null;
    const clean = target.endsWith("/") ? target.slice(0, -1) : target;
    if (!clean.startsWith("/")) return null;
    if (clean.slice(1).split("/").some((part) => !/^[a-zA-Z0-9_.-]+$/.test(part) || part === "." || part === "..")) return null;
    return { volume, target, readOnly: mode === "ro" };
  }
  // `docker compose config` also emits the long syntax; accept only a named
  // volume mount so a bind or tmpfs can never ride along hidden inside it.
  if (record(mount)) {
    if (mount.type !== "volume" || typeof mount.source !== "string" || !name.test(mount.source)) return null;
    if (mount.bind !== undefined || mount.tmpfs !== undefined) return null;
    if (mount.read_only !== undefined && typeof mount.read_only !== "boolean") return null;
    const sub = mount.volume;
    if (sub !== undefined && !record(sub)) return null;
    if (record(sub)) for (const key of Object.keys(sub)) if (key !== "nocopy") return null;
    const clean = typeof mount.target === "string" && mount.target.endsWith("/") ? mount.target.slice(0, -1) : typeof mount.target === "string" ? mount.target : "";
    if (!clean.startsWith("/")) return null;
    if (clean.slice(1).split("/").some((part) => !/^[a-zA-Z0-9_.-]+$/.test(part) || part === "." || part === "..")) return null;
    return { volume: mount.source, target: typeof mount.target === "string" ? mount.target : "", readOnly: mount.read_only === true };
  }
  return null;
}

/**
 * The single field policy for Compose services. Only these keys are allowed at
 * all, and the dangerous ones are called out explicitly so an operator reading
 * an error knows why a deployment was refused. This replaces the old source-form
 * deny-list, which happily accepted container_name, depends_on, extra_hosts and
 * the rest and could let a user-defined Compose file escape Egg's isolation.
 */
const ALLOWED_SERVICE_FIELDS = new Set([
  "image", "ports", "volumes", "environment", "networks", "restart",
  "command", "entrypoint", "user", "working_dir", "extra_hosts", "dns", "dns_search",
  "healthcheck", "labels", "logging", "deploy", "init", "stop_grace_period",
  "stdin_open", "tty", "platform", "pull_policy", "read_only", "expose",
]);
const FORBIDDEN_SERVICE_FIELDS = new Set([
  "container_name", "depends_on", "links", "external_links", "binds", "tmpfs",
  "privileged", "cap_add", "devices", "device_cgroup_rules", "network_mode",
  "pid", "ipc", "userns_mode", "security_opt", "extends", "profiles",
  "volumes_from", "mac_address", "sysctls", "ulimits", "shm_size",
  "cgroup", "cgroup_parent", "runtime", "group_add",
]);

function serviceFieldErrors(service: string, value: Record<string, unknown>): string[] {
  const errors: string[] = [];
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_SERVICE_FIELDS.has(key)) errors.push(`Service ${service} uses ${key}, which Egg does not support`);
    else if (!ALLOWED_SERVICE_FIELDS.has(key)) errors.push(`Unsupported ${service} field: ${key}`);
  }
  return errors;
}

/**
 * Compatibility adapter for callers still holding a source-form Compose file.
 * It never decides anything on its own: the same validator that guards the
 * resolved form Docker executes guards this one too.
 */
export function validateComposeSpec(input: unknown): string[] {
  if (!record(input) || !record(input.services) || Object.keys(input.services).length === 0) return ["Compose requires services"];
  const services: Record<string, unknown> = {};
  for (const [service, raw] of Object.entries(input.services)) {
    services[service] = { image: "egg-placeholder:latest", ...(record(raw) ? raw : {}) };
  }
  const { errors } = validateResolvedCompose(
    { services, volumes: input.volumes ?? {} },
    { service: Object.keys(services)[0] ?? "", containerPort: null, project: "egg-placeholder" },
    { sourceForm: true }
  );
  for (const key of Object.keys(input)) if (!["services", "volumes", "name"].includes(key)) errors.push(`Unsupported Compose field: ${key}`);
  return errors;
}

const COMPOSE_SERVICE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * Validate the canonical, resolved Compose form that `docker compose config`
 * emitted on the target. The original file is never executed; what runs is this
 * resolved output, so validating it bounds exactly what a deploy may do.
 *
 * The supported subset: services with prebuilt images, loopback-only host
 * ports, no build steps, no privileged options, and named volumes declared at
 * the top level. The main service gets its port from Egg and publishes nothing
 * itself; aux services stay private to the project's Compose network except
 * for their loopback ports.
 */
export function validateResolvedCompose(
  input: unknown,
  main: { service: string; containerPort: number | null; project: string },
  opts: { sourceForm?: boolean } = {}
): { errors: string[]; aux: string[] } {
  const errors: string[] = [];
  if (!record(input) || !record(input.services) || Object.keys(input.services).length === 0) {
    return { errors: ["Compose requires services"], aux: [] };
  }
  for (const key of Object.keys(input)) if (!["services", "volumes", "networks", "name"].includes(key)) errors.push(`Unsupported Compose field: ${key}`);
  const volumes = record(input.volumes) ? (input.volumes as Record<string, unknown>) : {};
  const declared = new Set(Object.keys(volumes));
  if (input.volumes !== undefined && !record(input.volumes)) errors.push("Invalid volumes");
  const networkRecord = record(input.networks) ? (input.networks as Record<string, unknown>) : {};
  if (input.networks !== undefined && !record(input.networks)) errors.push("Invalid networks");
  const declaredNetworks = new Set(Object.keys(networkRecord));
  const isExternal = (v: unknown) => v !== undefined && v !== null && v !== false;
  for (const [name, value] of Object.entries(networkRecord)) {
    if (!COMPOSE_SERVICE.test(name) || !record(value) || isExternal(value.external)) { errors.push(`Invalid network: ${name}`); continue; }
    // Like volumes: an external or renamed network would carry this deployment
    // outside the project's own Compose namespace, so it is refused outright.
    if (typeof value.name === "string" && value.name !== `${main.project}_${name}`) {
      errors.push(`Invalid network: ${name}`);
    }
    for (const field of Object.keys(value)) {
      if (field !== "name" && field !== "driver") errors.push(`Invalid network: ${name}`);
      if (field === "driver" && value.driver !== "bridge") errors.push(`Invalid network: ${name}`);
    }
  }
  for (const [name, value] of Object.entries(volumes)) {
    if (!COMPOSE_SERVICE.test(name) || !record(value) || isExternal(value.external)) { errors.push(`Invalid volume: ${name}`); continue; }
    // Config resolves a declared volume's physical name to `<project>_<key>`. A
    // name pointing anywhere else would let an aux service mount another
    // project's data volume, so a foreign name is refused outright.
    if (typeof value.name === "string" && value.name !== `${main.project}_${name}`) {
      errors.push(`Invalid volume: ${name}`);
    }
    for (const field of Object.keys(value)) {
      if (field !== "name" && field !== "driver") errors.push(`Invalid volume: ${name}`);
      if (field === "driver" && value.driver !== "local") errors.push(`Invalid volume: ${name}`);
    }
  }
  const services = Object.keys(input.services).filter((s) => COMPOSE_SERVICE.test(s));
  if (!services.includes(main.service)) errors.push(`The service ${main.service} is not defined`);
  const aux: string[] = [];
  for (const [service, value] of Object.entries(input.services)) {
    if (!COMPOSE_SERVICE.test(service) || !record(value)) { errors.push(`Invalid service: ${service}`); continue; }
    if (value.build !== undefined && value.build !== null) errors.push(`Service ${service} builds an image. Compose services must use prebuilt images.`);
    if (typeof value.image !== "string" || value.image.length === 0 || !IMAGE_REF.test(value.image)) errors.push(`Invalid image: ${service}`);
    errors.push(...serviceFieldErrors(service, value));
    const restart = typeof value.restart === "string" ? value.restart : "";
    if (service === main.service && restart && restart !== "no") errors.push(`Service ${service} sets its own restart policy; Egg manages the main service`);
    if (service !== main.service) aux.push(service);
    const ports = value.ports;
    if (ports !== undefined && ports !== null) {
      if (!Array.isArray(ports)) errors.push(`Invalid port list: ${service}`);
      else for (const entry of ports) {
        const target = typeof entry === "string" ? entry : record(entry) ? `${entry.host_ip ?? ""}:${entry.published}:${entry.target}` : "";
        if (service === main.service && !opts.sourceForm) {
          if (ports.length > 0) errors.push(`Service ${service} must not publish ports; Egg maps the project's listen port to it`);
        } else if (!/^127\.0\.0\.1:(\d{1,5}):(\d{1,5})$/.test(target) || [target.split(":")[1], target.split(":")[2]].some((n) => Number(n) < 1 || Number(n) > 65535)) {
          errors.push(`Service ${service} must bind its host ports to 127.0.0.1 only`);
        }
      }
    }
    if (Array.isArray(value.volumes)) {
      for (const mount of value.volumes) {
        const parsed = parseComposeMount(mount);
        if (!parsed || /[\/\.]/.test(parsed.volume) || !declared.has(parsed.volume)) {
          errors.push(`Service ${service} mounts ${typeof mount === "string" ? mount : "a volume"} outside the declared named volumes`);
        }
      }
    } else if (value.volumes !== undefined && value.volumes !== null) {
      errors.push(`Invalid volume list: ${service}`);
    }
    // A service may join only networks declared at the top level, which the
    // namespace checks above keep inside this project's Compose namespace.
    if (value.networks !== undefined && value.networks !== null) {
      const joined = Array.isArray(value.networks)
        ? value.networks
        : record(value.networks) ? Object.keys(value.networks) : null;
      if (joined === null) errors.push(`Invalid network list: ${service}`);
      else for (const id of joined) {
        if (typeof id !== "string" || !declaredNetworks.has(id)) {
          errors.push(`Service ${service} joins an undeclared network`);
        }
      }
    }
    if (value.environment !== undefined && value.environment !== null && !record(value.environment)) errors.push(`Invalid environment: ${service}`);
  }
  return { errors, aux };
}

/**
 * The image Docker resolved for the main service. The same validated subset is
 * used for the image and for the mounts, so an image that passed validation is
 * the one that gets tagged and run.
 */
export function composeMainImage(input: unknown, mainService: string): string | null {
  if (!record(input) || !record(input.services)) return null;
  const service = (input.services as Record<string, unknown>)[mainService];
  if (!record(service) || typeof service.image !== "string" || !IMAGE_REF.test(service.image)) return null;
  return service.image;
}

/**
 * Compose resolves the user's YAML itself, so no YAML parser runs on the control
 * plane. Still refuse parser-level escape hatches in the canonical output Egg
 * is about to execute: custom tags (`!include`, `!!python/...`), anchors/aliases
 * and merge keys. None appear in a plain `docker compose config` result, and
 * each of them could change what a later tool sees without changing the JSON
 * Egg validated.
 */
export function unsafeComposeYaml(canonical: string): string | null {
  if (/(^|:\s+|-\s+)!{1,2}[a-zA-Z]/.test(canonical)) return "YAML tags are not allowed in a Compose file";
  if (/(^|:\s+|-\s+)[&*][a-zA-Z0-9_-]+|^\s*<<\s*:/m.test(canonical)) return "YAML anchors, aliases and merge keys are not allowed in a Compose file";
  return null;
}

/**
 * The `docker create` volume flags for the main Compose service. Compose itself
 * prefixes named volumes with the project, so the mount uses the same real
 * name the aux services would see.
 */
export function composeMainVolumes(input: unknown, mainService: string, project: string): string[] {
  if (!record(input) || !record(input.services) || !record((input.services as Record<string, unknown>)[mainService])) return [];
  const service = (input.services as Record<string, unknown>)[mainService] as Record<string, unknown>;
  if (!Array.isArray(service.volumes)) return [];
  return service.volumes
    .map((mount) => {
      // The same parse the Compose subset was validated with, so what runs is
      // exactly what was allowed. An unparseable mount never reaches docker.
      const parsed = parseComposeMount(mount);
      if (!parsed) throw new Error("Invalid volume mount");
      return `${project}_${parsed.volume}:${parsed.target}${parsed.readOnly ? ":ro" : ""}`;
    });
}
