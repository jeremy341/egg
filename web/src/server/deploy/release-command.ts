import { RELEASE_COMMAND_TIMEOUT_SECONDS } from "@/lib/release-command";
import { cpuQuotaPercent, releaseEnvFile, renderBuildEnv } from "@/server/deploy/container-build";
import { releaseDir, RELEASE_ID } from "@/server/deploy/layout";
import { dockerCreateCommand } from "@/server/deploy/remote";
import { shellQuote } from "@/server/ssh/connection";

/**
 * The release command runs once per production deploy, after the build and before anything is switched.
 * Native projects run it in the new release folder, under the systemd scope the build uses. Docker
 * projects (Dockerfile, Compose, image) run it in a one-off container from the new image, with the
 * same variables and limits as the app. Either way the old release keeps serving: a non-zero exit or a
 * timeout fails the deploy before the switch, and the new release folder is removed by the usual cleanup.
 *
 * Rollbacks never run it, because they switch to a release that already ran its command. Previews never
 * run it either: a pull request runs untrusted code, so it only gets preview variables and no database links.
 */

/** timeout(1) exits with this code when it stopped the command. */
export const RELEASE_COMMAND_TIMEOUT_EXIT = 124;

/** The variables as the app's unit sets them: the saved set, then NODE_ENV, and PORT and HOST for web apps. */
export function renderReleaseEnv(env: Record<string, string>, port: number | null): string {
  return renderBuildEnv({
    ...env,
    NODE_ENV: "production",
    ...(port ? { PORT: String(port), HOST: "0.0.0.0" } : {}),
  });
}

/** Name of the systemd scope a native release command runs in. */
export function releaseScopeName(releaseId: string): string {
  if (!RELEASE_ID.test(releaseId)) throw new Error("The release id is not valid.");
  return `egg-release-${releaseId.slice(0, 8)}`;
}

/** The message the owner sees for an exit code. The current release is still running in every case. */
export function releaseCommandFailure(code: number): string {
  if (code === RELEASE_COMMAND_TIMEOUT_EXIT) {
    return `The release command took longer than ${RELEASE_COMMAND_TIMEOUT_SECONDS / 60} minutes and was stopped. The current release is still running.`;
  }
  return `The release command failed (exit ${code}). The current release is still running.`;
}

/**
 * Native: load the release variables, then run the command in the new release folder under a
 * kernel-enforced scope. The command gets the app's memory and CPU ceilings, so it cannot starve
 * the live app beside it.
 */
export function nativeReleaseCommandScript(a: {
  home: string;
  slug: string;
  releaseId: string;
  command: string;
  /** Extra PATH entries, such as the Python venv the app runs with. */
  pathPrefix?: string;
  memoryMb?: number;
  /** CPU ceiling in cores. */
  cpus: number;
}): string {
  const envFile = releaseEnvFile(a.home, a.slug, a.releaseId);
  const limits = [
    ...(a.memoryMb ? [`--property=MemoryMax=${Math.floor(a.memoryMb)}M`] : []),
    "--property=MemorySwapMax=0",
    `--property=CPUQuota=${cpuQuotaPercent(a.cpus)}%`,
    "--property=TasksMax=4096",
  ];
  const run = [
    "systemd-run", "--scope", "--quiet", "--collect", `--unit=${releaseScopeName(a.releaseId)}`,
    ...limits,
    "--",
    "timeout", "-s", "TERM", String(RELEASE_COMMAND_TIMEOUT_SECONDS),
    "bash", "-lc", a.command,
  ].map(shellQuote).join(" ");
  return [
    // The file is removed on every exit, including a failed load, so variables never outlive the command.
    `trap ${shellQuote(`rm -f -- ${shellQuote(envFile)}`)} EXIT`,
    `. ${shellQuote(envFile)} || exit 1`,
    `rm -f -- ${shellQuote(envFile)}`,
    `cd -- ${shellQuote(releaseDir(a.home, a.slug, a.releaseId))} || exit 1`,
    a.pathPrefix ? `export PATH=${shellQuote(a.pathPrefix)}:"$PATH"` : "",
    run,
  ].filter((line) => line !== "").join("\n") + "\n";
}

/**
 * Docker: a one-off container from the new image, with the app's variables, volumes and limits. Networks
 * that exist are joined before it starts (the Compose project's network, and a linked database's). A
 * network that does not exist yet is skipped, so on a first deploy the command cannot reach services
 * the Compose file starts later; the command then fails and the old release keeps running.
 */
export function dockerReleaseCommandScript(a: {
  /** The release container's name. It is removed whatever happens. */
  container: string;
  image: string;
  env: Record<string, string>;
  command: string;
  volumes?: string[];
  networks: string[];
  memoryMb?: number;
  cpus?: number;
  pidsLimit?: number;
}): string {
  const name = shellQuote(a.container);
  const create = dockerCreateCommand({
    container: a.container,
    image: a.image,
    env: a.env,
    hostPort: null,
    containerPort: null,
    portMappings: [],
    volumes: a.volumes,
    memoryMb: a.memoryMb,
    cpus: a.cpus,
    pidsLimit: a.pidsLimit,
    shellCommand: a.command,
  });
  return [
    `docker rm -f ${name} >/dev/null 2>&1 || true`,
    `trap ${shellQuote(`docker rm -f ${name} >/dev/null 2>&1`)} EXIT`,
    `${create} >/dev/null || exit 1`,
    ...a.networks.map((network) =>
      `if docker network inspect ${shellQuote(network)} >/dev/null 2>&1; then docker network connect ${shellQuote(network)} ${name} >/dev/null || exit 1; fi`
    ),
    `timeout -s TERM ${RELEASE_COMMAND_TIMEOUT_SECONDS} docker start -a ${name}`,
  ].join("\n") + "\n";
}
