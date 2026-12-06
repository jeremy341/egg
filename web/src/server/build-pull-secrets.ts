import { registryCredentialsForDeploy } from "@/server/registry-credentials";
import { shellQuote } from "@/server/ssh/connection";

/** Only inspect a small prefix of user-controlled Dockerfile or Compose text. */
export const MAX_REGISTRY_SCAN_CHARS = 256 * 1024;
/** A malformed or deliberately noisy file cannot trigger an unbounded login loop. */
export const MAX_BUILD_REGISTRY_HOSTS = 16;

const DOCKER_HUB_HOSTS = ["docker.io", "index.docker.io", "registry-1.docker.io"] as const;
const DOCKER_HUB_HOST_SET = new Set<string>(DOCKER_HUB_HOSTS);

export type BuildPullAuthCommand = {
  host: string;
  command: string;
  /** Present only for docker login; delivered through the SSH channel's stdin. */
  stdin?: string;
};

export type BuildPullAuthPlan = {
  beforeBuild: BuildPullAuthCommand[];
  afterBuild: BuildPullAuthCommand[];
};

type PullAuthProject = { id: string };

const emptyPlan = (): BuildPullAuthPlan => ({ beforeBuild: [], afterBuild: [] });

/**
 * Resolve the registry part of an image reference using Docker's first path
 * component rule. A single-component name such as `nginx:latest` is still a
 * Docker Hub image; an explicit host is present when there is a slash and the
 * first component contains a dot or colon, or is `localhost`.
 */
function registryHostOfImage(raw: string): string | null {
  const image = raw.trim();
  if (!image || image.startsWith("$") || /^(?:scratch|null|~)$/i.test(image)) return null;

  const slash = image.indexOf("/");
  if (slash < 0) return "docker.io";

  const first = image.slice(0, slash);
  if (first === "localhost" || first.includes(".") || first.includes(":")) return first.toLowerCase();
  return "docker.io";
}

function stripYamlComment(value: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quote === '"' && char === "\\") {
      i++;
      continue;
    }
    if (quote === "'" && char === "'" && value[i + 1] === "'") {
      i++;
      continue;
    }
    if (quote && char === quote) {
      quote = null;
      continue;
    }
    if (!quote && (char === "'" || char === '"')) {
      quote = char;
      continue;
    }
    if (!quote && char === "#" && (i === 0 || /\s/.test(value[i - 1]))) return value.slice(0, i).trim();
  }
  return value.trim();
}

function composeImageScalar(raw: string): string {
  let value = stripYamlComment(raw).trim();
  if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
    const quote = value[0];
    value = value.slice(1, -1);
    if (quote === "'") value = value.replace(/''/g, "'");
  }
  // Compose permits anchors before a scalar. The alias itself is not a known
  // image reference, but an anchor's literal value still is.
  if (value.startsWith("&")) value = value.slice(1).trim().split(/\s+/, 2)[1] ?? "";
  return value;
}

function addHost(hosts: string[], seen: Set<string>, image: string): void {
  const host = registryHostOfImage(image);
  if (!host || seen.has(host) || hosts.length >= MAX_BUILD_REGISTRY_HOSTS) return;
  seen.add(host);
  hosts.push(host);
}

/**
 * Find registry hosts in Dockerfile `FROM` instructions and Compose `image:`
 * scalars. This deliberately handles just those two small syntaxes and scans
 * only a bounded prefix, so it remains predictable for arbitrary project text.
 */
export function detectRegistryHosts(content: string): string[] {
  const source = content.slice(0, MAX_REGISTRY_SCAN_CHARS);
  const hosts: string[] = [];
  const seen = new Set<string>();

  let continued = "";
  for (const rawLine of source.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!continued && (!line || line.startsWith("#"))) continue;
    const hasContinuation = /\\\s*$/.test(line);
    if (hasContinuation) line = line.replace(/\\\s*$/, "").trimEnd();
    continued = continued ? `${continued} ${line}` : line;
    if (hasContinuation) continue;

    const from = /^FROM\s+(.+)$/i.exec(continued);
    if (from) {
      const parts = from[1].trim().split(/\s+/);
      let i = 0;
      while (i < parts.length && parts[i].startsWith("--")) {
        // `--platform` may be written with or without `=`.
        i += parts[i] === "--platform" ? 2 : 1;
      }
      if (i < parts.length) addHost(hosts, seen, parts[i]);
    }

    const image = /^image\s*:\s*(.*?)\s*$/i.exec(continued);
    if (image) addHost(hosts, seen, composeImageScalar(image[1]));
    continued = "";
    if (hosts.length >= MAX_BUILD_REGISTRY_HOSTS) break;
  }

  // A final continued Dockerfile instruction has no terminating newline.
  if (continued) {
    const from = /^FROM\s+(.+)$/i.exec(continued);
    if (from) {
      const parts = from[1].trim().split(/\s+/);
      let i = 0;
      while (i < parts.length && parts[i].startsWith("--")) i += parts[i] === "--platform" ? 2 : 1;
      if (i < parts.length) addHost(hosts, seen, parts[i]);
    }
    const image = /^image\s*:\s*(.*?)\s*$/i.exec(continued);
    if (image) addHost(hosts, seen, composeImageScalar(image[1]));
  }

  return hosts;
}

function matchingCredentialHost(host: string, credentialHosts: Set<string>): string | null {
  if (!DOCKER_HUB_HOST_SET.has(host)) return credentialHosts.has(host) ? host : null;
  // Docker Hub aliases all use the same auth endpoint. Prefer the canonical
  // stored host, then the documented aliases accepted by the credential API.
  return DOCKER_HUB_HOSTS.find((candidate) => credentialHosts.has(candidate)) ?? null;
}

/**
 * Build a short-lived Docker login/logout plan for image registries referenced
 * by this project's Dockerfile or Compose file. Passwords are only attached as
 * stdin payloads; they never appear in the remote command string.
 */
export async function planPullAuth(project: PullAuthProject, content: string): Promise<BuildPullAuthPlan> {
  const hosts = detectRegistryHosts(content);
  if (hosts.length === 0) return emptyPlan();

  const credentials = await registryCredentialsForDeploy(project.id);
  const byHost = new Map(credentials.map((credential) => [credential.registry.toLowerCase(), credential]));
  const beforeBuild: BuildPullAuthCommand[] = [];
  const afterBuild: BuildPullAuthCommand[] = [];
  const loggedInHosts = new Set<string>();

  for (const host of hosts) {
    const credentialHost = matchingCredentialHost(host, new Set(byHost.keys()));
    if (!credentialHost) continue;
    const loginHost = DOCKER_HUB_HOST_SET.has(host) ? "docker.io" : host;
    if (loggedInHosts.has(loginHost)) continue;
    const credential = byHost.get(credentialHost);
    if (!credential) continue;

    loggedInHosts.add(loginHost);
    beforeBuild.push({
      host: loginHost,
      command: `docker login ${shellQuote(loginHost)} -u ${shellQuote(credential.username)} --password-stdin`,
      stdin: credential.secret,
    });
    afterBuild.push({ host: loginHost, command: `docker logout ${shellQuote(loginHost)}` });
  }

  return { beforeBuild, afterBuild };
}
