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

/** Target operations must leave the live release intact until atomic activation; ambiguous failures need
 * reconciliation, and discard must preserve persistent data. */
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

/** Emit validated Dockerfile flags; build-argument values travel through the private env file so they
 * never appear in the echoed command or logs. */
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

/** Read build-argument names from the sealed project blob; malformed data yields no names. */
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

/** Use one volume parser for validation and rendering; accept only named volumes at absolute paths,
 * with an optional `:ro`, so the checked mount is the deployed mount. */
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

/** Allow only fields in the supported Compose subset; refusing unknown fields prevents options such as
 * `container_name` or `extra_hosts` from escaping Egg's isolation. */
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

/** Validate source-form Compose through the same policy used for Docker's resolved config. */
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

/** Validate the resolved Compose config that will run on the target. Only prebuilt images, loopback
 * ports, unprivileged services, and declared named volumes are supported. */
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

/** Use the validated image from the resolved Compose subset that will be tagged and run. */
export function composeMainImage(input: unknown, mainService: string): string | null {
  if (!record(input) || !record(input.services)) return null;
  const service = (input.services as Record<string, unknown>)[mainService];
  if (!record(service) || typeof service.image !== "string" || !IMAGE_REF.test(service.image)) return null;
  return service.image;
}

/** Reject parser escape hatches in Compose's canonical output; tags, aliases, and merge keys could make
 * later tools interpret something different from the JSON Egg validated. */
export function unsafeComposeYaml(canonical: string): string | null {
  if (/(^|:\s+|-\s+)!{1,2}[a-zA-Z]/.test(canonical)) return "YAML tags are not allowed in a Compose file";
  if (/(^|:\s+|-\s+)[&*][a-zA-Z0-9_-]+|^\s*<<\s*:/m.test(canonical)) return "YAML anchors, aliases and merge keys are not allowed in a Compose file";
  return null;
}

/** Prefix named volume flags with the Compose project so main and auxiliary services share the same volumes. */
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
