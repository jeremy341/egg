import { shellQuote } from "@/server/ssh/connection";
import { removeManagedDownloadCache } from "@/server/deploy/download-cache";
import { APP_OOM_SCORE_ADJUST } from "@/server/deploy/container-build";
import { ENV_KEY } from "@/server/deploy/runtime";
import {
  FOLDER_MARKER,
  RELEASE_ID,
  SH_MARKER_HELPERS,
  UNIT_MARKER,
  currentEnvLink,
  currentLink,
  envDir,
  envFileOf,
  projectDir,
  releaseDir,
  scopedSlug,
  sharedDir,
} from "@/server/deploy/layout";

/** Remote scripts use `bash -s`; quote interpolated values and validate ids/slugs before building them. */

const HEAD = "set -euo pipefail\n";

const UUID_RE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** The ownership line of every unit Egg writes. The scope is the server discriminator. */
export function ownershipMarker(slug: string, scope?: string) {
  return `${UNIT_MARKER} project=${slug}${scope ? ` scope=${scope}` : ""}\n`;
}

/** Move legacy `.env` files out of served releases and update only units marked for this project.
 * Requires `SH_MARKER_HELPERS` and must preserve the caller script's success state. */
export const SH_ENV_HELPERS =
  // Replace one exact line of a unit file, keeping its mode.
  `egg_fix_env() { local f="$1" old="$2" new="$3" t l; [ -f "$f" ] && [ ! -L "$f" ] || return 0; grep -qxF -- "$old" "$f" || return 0; t="$f.egg-tmp-$$"; ` +
  `while IFS= read -r l || [ -n "$l" ]; do if [ "$l" = "$old" ]; then printf '%s\\n' "$new"; else printf '%s\\n' "$l"; fi; done < "$f" > "$t" || { rm -f -- "$t"; return 0; }; ` +
  `chmod --reference="$f" -- "$t" 2>/dev/null || chmod 644 -- "$t"; mv -f -- "$t" "$f"; }\n` +
  // Copy a legacy file to its new place with mode 600, unless the new one already exists.
  `egg_env_copy() { local src="$1" dst="$2" t; [ -e "$dst" ] && return 0; [ -f "$src" ] && [ ! -L "$src" ] || return 1; t="$dst.tmp-$$"; ` +
  `( umask 077; cp -- "$src" "$t" ) && chmod 600 -- "$t" && mv -f -- "$t" "$dst"; }\n` +
  `egg_own_unit() { [ -f "$1" ] && [ ! -L "$1" ] && grep -qE "^${UNIT_MARKER} project=$2( |\\$)" "$1" 2>/dev/null; }\n` +
  `egg_migrate_env() {\n` +
  `  local p="$1" unitdir="$2" slug="$3" d id cur f legacy\n` +
  `  [ -d "$p/releases" ] || return 0\n` +
  `  mkdir -p -- "$p/env" && chmod 700 -- "$p/env" || return 0\n` +
  `  for d in "$p"/releases/*/; do\n` +
  `    d=\${d%/}; id=\${d##*/}\n` +
  `    [[ "$id" =~ ^${UUID_RE}$ ]] || continue\n` +
  `    [ -f "$d/.env" ] && [ ! -L "$d/.env" ] || continue\n` +
  `    egg_env_copy "$d/.env" "$p/env/$id.env" || continue\n` +
  `    for f in "$unitdir/egg-$slug-"*.service; do egg_own_unit "$f" "$slug" && egg_fix_env "$f" "EnvironmentFile=$d/.env" "EnvironmentFile=$p/env/$id.env"; done\n` +
  `  done\n` +
  `  cur=$(readlink "$p/current" 2>/dev/null || true); id=\${cur##*/}\n` +
  `  if [[ "$id" =~ ^${UUID_RE}$ ]] && [ -f "$p/env/$id.env" ] && [ "$(readlink "$p/current.env" 2>/dev/null || true)" != "$p/env/$id.env" ]; then\n` +
  `    ln -sfn -- "$p/env/$id.env" "$p/current.env.new" && mv -Tf -- "$p/current.env.new" "$p/current.env"\n` +
  `  fi\n` +
  `  if [ -L "$p/current.env" ]; then\n` +
  `    for f in "$unitdir/egg-$slug"*.service; do\n` +
  `      egg_own_unit "$f" "$slug" || continue\n` +
  `      egg_fix_env "$f" "EnvironmentFile=$p/current/.env" "EnvironmentFile=$p/current.env"\n` +
  `      egg_fix_env "$f" "EnvironmentFile=-$p/current/.env" "EnvironmentFile=-$p/current.env"\n` +
  `    done\n` +
  `  fi\n` +
  `  systemctl daemon-reload >/dev/null 2>&1 || true\n` +
  // A legacy file goes only once its copy exists and no unit of this project still names it.
  `  for d in "$p"/releases/*/; do\n` +
  `    d=\${d%/}; id=\${d##*/}; legacy="$d/.env"\n` +
  `    [[ "$id" =~ ^${UUID_RE}$ ]] || continue\n` +
  `    [ -f "$legacy" ] && [ ! -L "$legacy" ] && [ -f "$p/env/$id.env" ] || continue\n` +
  `    if grep -sqF -- "$legacy" "$unitdir"/egg-"$slug"*.service; then continue; fi\n` +
  `    if [ "$cur" = "$d" ] && grep -sqF -- "$p/current/.env" "$unitdir"/egg-"$slug"*.service; then continue; fi\n` +
  `    rm -f -- "$legacy" && echo "Moved the variables of release \${id:0:8} out of its folder"\n` +
  `  done\n` +
  `  return 0\n` +
  `}\n`;

export function migrateEnvCall(home: string, slug: string, unitDir: string) {
  return `egg_migrate_env ${shellQuote(projectDir(home, slug))} ${shellQuote(unitDir)} ${shellQuote(slug)} || true\n`;
}
/** Exit code when a folder or service on the container is not ours and must not be touched. */
export const NOT_OURS_EXIT = 30;

/** Create Egg-owned project folders, refusing links or user data so deploys cannot overwrite them. */
export function prepareDirs(home: string, slug: string, scope?: string) {
  const p = projectDir(home, slug);
  const ours = scope ? `egg_dir_managed ${shellQuote(p)} ${shellQuote(scope)}` : `egg_dir_managed ${shellQuote(p)}`;
  return (
    HEAD +
    SH_MARKER_HELPERS +
    `p=${shellQuote(p)}\n` +
    `if [ -L "$p" ]; then echo "$p is a link, so Egg will not write into it." >&2; exit ${NOT_OURS_EXIT}; fi\n` +
    `if [ -e "$p" ] && [ ! -d "$p" ]; then echo "$p exists and is not a folder." >&2; exit ${NOT_OURS_EXIT}; fi\n` +
    `if [ -d "$p" ] && ! ${ours} && [ -n "$(ls -A "$p")" ]; then echo "$p already exists and was not created by Egg, so it was left alone." >&2; exit ${NOT_OURS_EXIT}; fi\n` +
    `e=${shellQuote(envDir(home, slug))}\n` +
    `if [ -L "$e" ] || { [ -e "$e" ] && [ ! -d "$e" ]; }; then echo "$e is not a folder, so Egg will not write variables into it." >&2; exit ${NOT_OURS_EXIT}; fi\n` +
    `mkdir -p ${shellQuote(`${p}/incoming`)} ${shellQuote(`${p}/releases`)} ${shellQuote(sharedDir(home, slug))}\n` +
    // Runtime variables live here, outside every release folder (a release folder can be served over HTTP).
    `mkdir -p "$e" && chmod 700 "$e"\n` +
    `printf '%s\\n' ${shellQuote(scope ?? "")} > ${shellQuote(`${p}/${FOLDER_MARKER}`)}\n`
  );
}

/** Refuse an existing unit unless its marker belongs to this project; host-global unit names can
 * collide with preview slugs. Callers without a project check only the marker. */
export function guardUnitFree(unitDir: string, unit: string, project?: string, scope?: string) {
  const ours = project === undefined
    ? `egg_unit_marked "$f"`
    : scope === undefined
      ? `egg_unit_ours "$f" ${shellQuote(project)}`
      : `egg_unit_ours "$f" ${shellQuote(project)} ${shellQuote(scope)}`;
  const own = project === undefined
    ? ""
    : `if egg_unit_marked "$f" && ! ${ours}; then echo "${unit} was created by Egg for another project, so it was left alone." >&2; exit ${NOT_OURS_EXIT}; fi\n`;
  return (
    HEAD +
    SH_MARKER_HELPERS +
    `f=${shellQuote(`${unitDir}/${unit}`)}\n` +
    `if { [ -e "$f" ] || [ -L "$f" ]; } && ! egg_unit_marked "$f"; then echo "${unit} already exists and was not created by Egg, so it was left alone." >&2; exit ${NOT_OURS_EXIT}; fi\n` +
    own
  );
}

/** systemd expands $VAR and %specifiers in ExecStart; double them so bash sees them. */
export function systemdEscape(value: string) {
  return value.replace(/\$/g, "$$$$").replace(/%/g, "%%");
}

export function unitFile(args: {
  slug: string;
  description: string;
  workDir: string;
  envFile: string;
  port: number | null;
  startCommand: string;
  /** Extra PATH entries, such as the Python venv. */
  pathPrefix?: string;
  /** Short hash of the server id; isolates same-slug projects from other accounts. */
  scope?: string;
  /** Runtime CPU ceiling for the project, in cores. */
  cpuCores?: number;
  /** Runtime memory ceiling for the project, in megabytes. */
  memoryLimitMb?: number;
}) {
  const path = args.pathPrefix
    ? `Environment=PATH=${args.pathPrefix}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n`
    : "";
  const cpuQuotaPercent = Number.isFinite(args.cpuCores) && Number(args.cpuCores) > 0
    ? Math.max(10, Math.round(Math.min(Number.MAX_SAFE_INTEGER, Number(args.cpuCores) * 100)))
    : null;
  const memoryLimit = Number.isFinite(args.memoryLimitMb) && Number(args.memoryLimitMb) > 0
    ? Math.max(1, Math.floor(Number(args.memoryLimitMb)))
    : null;
  return (
    ownershipMarker(args.slug, args.scope) +
    `[Unit]\nDescription=${args.description.replace(/[\r\n]/g, " ")}\nAfter=network.target\n\n` +
    `[Service]\nType=simple\nWorkingDirectory=${args.workDir}\n` +
    `EnvironmentFile=${args.envFile}\n` +
    (args.port === null ? "" : `Environment=PORT=${args.port}\nEnvironment=HOST=0.0.0.0\n`) + `Environment=NODE_ENV=production\n` +
    path +
    // login shell so tools installed with nvm and friends are on PATH
    `ExecStart=/bin/bash -lc ${JSON.stringify(systemdEscape(`exec ${args.startCommand}`))}\n` +
    `Restart=always\nRestartSec=3\n` +
    // The kernel's out-of-memory killer takes a build (which runs at +500) before this app.
    `OOMScoreAdjust=${APP_OOM_SCORE_ADJUST}\n` +
    // These are the project's runtime ceilings; the host's limits still apply.
    (cpuQuotaPercent === null ? "" : `CPUQuota=${cpuQuotaPercent}%\n`) +
    (memoryLimit === null ? "" : `MemoryMax=${memoryLimit}M\nMemorySwapMax=0\n`) +
    `\n` +
    `[Install]\nWantedBy=multi-user.target\n`
  );
}

export function installUnit(unitDir: string, unit: string) {
  return (
    HEAD +
    `[ -f ${shellQuote(`${unitDir}/${unit}`)} ]\n` +
    `systemctl daemon-reload\nsystemctl enable ${shellQuote(unit)} >/dev/null 2>&1 || true\n`
  );
}

/** Restore the production unit after cancellation/failure before activation. */
export function restoreUnit(unitDir: string, unit: string, content: string | null) {
  const file = `${unitDir}/${unit}`;
  const restore = content === null
    ? `rm -f ${shellQuote(file)}\nsystemctl disable ${shellQuote(unit)} >/dev/null 2>&1 || true\n`
    : `printf '%s' ${shellQuote(content)} > ${shellQuote(file)}\n`;
  return HEAD + restore + "systemctl daemon-reload\n";
}

/** Point `current` at a release (production) and restart the service. */
export function activateProduction(args: {
  home: string;
  slug: string;
  releaseId: string;
  unit: string;
  unitDir?: string;
  /** Desired unit content when restoring a prior deployment. */
  unitFile?: string | null;
  /** Unit content to restore if changing to this release cannot restart. */
  restoreUnitFile?: string | null;
  /** The container the live service runs, when switching away from a container. */
  stopContainer?: string;
}) {
  const link = currentLink(args.home, args.slug);
  const target = releaseDir(args.home, args.slug, args.releaseId);
  const envLink = currentEnvLink(args.home, args.slug);
  const envFile = envFileOf(args.home, args.slug, args.releaseId);
  const unitDir = args.unitDir ?? "/etc/systemd/system";
  const unitPath = `${unitDir}/${args.unit}`;
  const writeUnit = args.unitFile === undefined
    ? ""
    : args.unitFile === null
      ? `rm -f ${shellQuote(unitPath)}\nsystemctl daemon-reload\n`
      : `printf '%s' ${shellQuote(args.unitFile)} > ${shellQuote(unitPath)}\nsystemctl daemon-reload\n`;
  const restoreUnit = args.restoreUnitFile === undefined
    ? `if [ -n "$saved_unit" ]; then cp "$saved_unit" ${shellQuote(unitPath)}; else rm -f ${shellQuote(unitPath)}; fi\n`
    : args.restoreUnitFile === null
      ? `rm -f ${shellQuote(unitPath)}\nsystemctl disable ${shellQuote(args.unit)} >/dev/null 2>&1 || true\n`
      : `printf '%s' ${shellQuote(args.restoreUnitFile)} > ${shellQuote(unitPath)}\n`;
  // The target's variables file is made ready before anything is switched: the one in env/, or
  // (a release made before the files moved) a copy of its own .env. The unit then reads the
  // current.env link, which is switched together with `current`. The legacy file is deleted only
  // after the restart worked, by egg_migrate_env, so a failed switch can still go back.
  const prepareEnv =
    `mkdir -p ${shellQuote(envDir(args.home, args.slug))} && chmod 700 ${shellQuote(envDir(args.home, args.slug))}\n` +
    `egg_env_copy ${shellQuote(`${target}/.env`)} ${shellQuote(envFile)} || true\n` +
    `if [ ! -f ${shellQuote(envFile)} ]; then ( umask 077; : > ${shellQuote(envFile)} ); fi\n` +
    `old_env_link=$(readlink ${shellQuote(envLink)} 2>/dev/null || true)\n` +
    `ln -sfn ${shellQuote(envFile)} ${shellQuote(envLink + ".new")}\n` +
    `mv -Tf ${shellQuote(envLink + ".new")} ${shellQuote(envLink)}\n` +
    `egg_fix_env ${shellQuote(unitPath)} ${shellQuote(`EnvironmentFile=${link}/.env`)} ${shellQuote(`EnvironmentFile=${envLink}`)}\n` +
    `systemctl daemon-reload\n`;
  const restoreEnvLink =
    `  if [ -n "$old_env_link" ]; then ln -sfn "$old_env_link" ${shellQuote(envLink + ".new")} && mv -Tf ${shellQuote(envLink + ".new")} ${shellQuote(envLink)}; else rm -f ${shellQuote(envLink)}; fi\n`;
  return (
    HEAD +
    SH_MARKER_HELPERS +
    SH_ENV_HELPERS +
    `[ -d ${shellQuote(target)} ]\n` +
    `saved_unit=""\nif [ -f ${shellQuote(unitPath)} ]; then saved_unit=${shellQuote(unitPath)}.egg-previous-$$; cp ${shellQuote(unitPath)} "$saved_unit"; fi\n` +
    writeUnit +
    `old_link=$(readlink ${shellQuote(link)} 2>/dev/null || true)\n` +
    prepareEnv +
    `ln -sfn ${shellQuote(target)} ${shellQuote(link + ".new")}\n` +
    `mv -Tf ${shellQuote(link + ".new")} ${shellQuote(link)}\n` +
    // A container can outlive the service that ran it and keep answering on the port. Stopped, not
    // removed: the service restored after a failed restart starts it again.
    (args.stopContainer
      ? `systemctl stop ${shellQuote(args.unit)} >/dev/null 2>&1 || true\ndocker stop -- ${shellQuote(args.stopContainer)} >/dev/null 2>&1 || true\n`
      : "") +
    `if ! systemctl restart ${shellQuote(args.unit)}; then\n` +
    `  if [ -n "$old_link" ]; then ln -sfn "$old_link" ${shellQuote(link + ".new")} && mv -Tf ${shellQuote(link + ".new")} ${shellQuote(link)}; else rm -f ${shellQuote(link)}; fi\n` +
    restoreEnvLink +
    `  ${restoreUnit.trim()}\n` +
    `  systemctl daemon-reload || true\n  systemctl restart ${shellQuote(args.unit)} || true\n` +
    `  [ -z "$saved_unit" ] || rm -f "$saved_unit"\n  exit 1\nfi\n` +
    `[ -z "$saved_unit" ] || rm -f "$saved_unit"\n` +
    `echo "Switched to release ${args.releaseId.slice(0, 8)} and restarted"\n` +
    migrateEnvCall(args.home, args.slug, unitDir)
  );
}

export function startUnit(unit: string) {
  return HEAD + `systemctl restart ${shellQuote(unit)}\necho "Started ${unit}"\n`;
}

/** Start a production service that may have been stopped on purpose, and let it start at boot again. */
export function resumeUnit(unit: string) {
  return `systemctl enable ${shellQuote(unit)} >/dev/null 2>&1 || true\n` + startUnit(unit);
}

/**
 * Stop a production service and keep it stopped: disabling the unit stops a container reboot from starting it.
 * The unit file, releases, variables and data stay. `container` is the app's own Docker container, which can
 * outlive the `docker start -a` process systemd manages. reset-failed clears the exit status of the stop itself.
 */
export function stopUnit(unit: string, container?: string) {
  return (
    HEAD +
    `systemctl stop ${shellQuote(unit)}\n` +
    // An interrupted switch can leave the app running under the set-aside name.
    (container
      ? [container, setAsideName(container)].map((name) => `docker stop ${shellQuote(name)} >/dev/null 2>&1 || true\n`).join("")
      : "") +
    `systemctl disable ${shellQuote(unit)} >/dev/null 2>&1 || true\n` +
    `systemctl reset-failed ${shellQuote(unit)} >/dev/null 2>&1 || true\n` +
    `echo ${shellQuote(`Stopped ${unit}`)}\n`
  );
}

/** Wait until the app answers on its port. Exit 0 healthy, 1 timed out, 2 crashed. */
export function healthCheck(args: {
  unit: string;
  port: number;
  path: string;
  /** How long to keep trying. */
  timeoutSeconds: number;
  /** Pause between tries. */
  intervalSeconds?: number;
  /** How long one request may take. */
  requestTimeoutSeconds?: number;
}) {
  const path = args.path.startsWith("/") ? args.path : `/${args.path}`;
  return (
    `unit=${shellQuote(args.unit)}\nport=${Number(args.port)}\npath=${shellQuote(path)}\n` +
    `deadline=$((SECONDS + ${Number(args.timeoutSeconds)}))\n` +
    `while [ $SECONDS -lt $deadline ]; do\n` +
    `  state=$(systemctl is-active "$unit" 2>/dev/null || true)\n` +
    `  if [ "$state" = "failed" ]; then echo "Service crashed on start"; exit 2; fi\n` +
    `  if command -v curl >/dev/null 2>&1; then\n` +
    `    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time ${Number(args.requestTimeoutSeconds ?? 3)} "http://127.0.0.1:$port$path" || true)\n` +
    `    case "$code" in [234]??) echo "Healthy: HTTP $code on port $port"; exit 0;; esac\n` +
    `  elif (exec 3<>/dev/tcp/127.0.0.1/$port) 2>/dev/null; then echo "Healthy: port $port is accepting connections"; exit 0; fi\n` +
    `  sleep ${Number(args.intervalSeconds ?? 1)}\n` +
    `done\n` +
    `echo "No healthy response on port $port after ${Number(args.timeoutSeconds)}s"; exit 1\n`
  );
}

/** A worker has no HTTP endpoint. Require it to remain active without restarting. */
export function workerHealthCheck(unit: string) {
  return `unit=${shellQuote(unit)}\n` +
    `initial=$(systemctl show "$unit" -p NRestarts --value 2>/dev/null) || exit 1\n` +
    `for i in 1 2 3 4 5; do\n` +
    `  [ "$(systemctl is-active "$unit" 2>/dev/null)" = active ] || exit 1\n` +
    `  [ "$(systemctl show "$unit" -p NRestarts --value 2>/dev/null)" = "$initial" ] || exit 1\n` +
    `  sleep 1\n` +
    `done\necho 'Worker is active'\n`;
}

/**
 * `since` is a journalctl time such as "1 hour ago"; it is always shell-quoted.
 * `until` is whole seconds since the epoch: only entries up to then are read.
 */
export function journalTail(unit: string, lines = 40, since?: string, until?: number) {
  const window =
    (since ? ` --since ${shellQuote(since)}` : "") +
    (until !== undefined ? ` --until ${shellQuote(`@${Math.floor(Number(until))}`)}` : "");
  return (
    `journalctl -u ${shellQuote(unit)} -n ${Number(lines)}${window} --no-pager -o short-iso 2>&1 || true\n`
  );
}

/** Prune old release artifacts but preserve files owned by active builds; an interrupted build's
 * variables file remains until its release is safely removed. */
export function pruneReleases(
  home: string,
  slug: string,
  keep: string[],
  building: string[] = [],
  /** When given, releases made before the variables files moved are brought to the new layout first. */
  unitDir?: string,
  /** When true, each pruned release also loses its Docker image. Preview images use the pv- tag form. */
  dockerImages = false,
  /** Short hash of the server id, used to build the scoped image name. */
  scope?: string
) {
  const dir = `${projectDir(home, slug)}/releases`;
  const safeKeep = keep.filter((k) => RELEASE_ID.test(k));
  const safeBuilding = building.filter((k) => RELEASE_ID.test(k));
  const e = shellQuote(envDir(home, slug));
  const imageRepo = dockerImageTag(slug, "00000000", false, scope).split(":")[0];
  // The variables file of a release that is gone (or never went live) goes with it. The one the
  // current.env link names stays, whatever the lists say.
  const pruneEnvFiles =
    `keepenv=" ${safeKeep.join(" ")} ${safeBuilding.join(" ")} "\n` +
    `liveenv=$(readlink ${shellQuote(currentEnvLink(home, slug))} 2>/dev/null || true)\n` +
    `for f in ${e}/*.env; do\n` +
    `  [ -f "$f" ] && [ ! -L "$f" ] || continue\n` +
    `  n=\${f##*/}; id=\${n%.env}\n` +
    `  [[ "$id" =~ ^${UUID_RE}$ ]] || continue\n` +
    `  [ "$f" = "$liveenv" ] && continue\n` +
    `  if [[ "$keepenv" != *" $id "* ]]; then rm -f -- "$f"; fi\n` +
    `done\n`;
  return (
    HEAD +
    (unitDir ? SH_MARKER_HELPERS + SH_ENV_HELPERS : "") +
    // The variables files go first: they are the only plaintext here, and the folder step below may exit early.
    `building=" ${safeBuilding.join(" ")} "\n` +
    `for f in ${shellQuote(`${projectDir(home, slug)}/incoming`)}/*.buildenv; do\n` +
    `  [ -e "$f" ] || [ -L "$f" ] || continue\n` +
    `  n=\${f##*/}; id=\${n%.buildenv}\n` +
    `  if [[ "$id" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] && [[ "$building" != *" $id "* ]]; then rm -f -- "$f"; echo "Removed a leftover build variables file"; fi\n` +
    `done\n` +
    // The resolved Compose forms of a pruned release go with it. A kept or live release
    // keeps its own: rolling back to it reads them.
    `composekeep=" ${safeKeep.join(" ")} ${safeBuilding.join(" ")} "\n` +
    `composelive=$(readlink -- ${shellQuote(currentLink(home, slug))} 2>/dev/null || true)\n` +
    `for f in ${shellQuote(`${projectDir(home, slug)}/incoming`)}/*.compose.yaml ${shellQuote(`${projectDir(home, slug)}/incoming`)}/*.compose.json; do\n` +
    `  [ -e "$f" ] || [ -L "$f" ] || continue\n` +
    `  n=\${f##*/}; id=\${n%.compose.*}\n` +
    `  if [[ "$id" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] && [[ "$composekeep" != *" $id "* ]] && [[ "\${composelive##*/}" != "$id" ]]; then rm -f -- "$f"; fi\n` +
    `done\n` +
    (unitDir ? migrateEnvCall(home, slug, unitDir) : "") +
    pruneEnvFiles +
    `cd ${shellQuote(dir)} 2>/dev/null || exit 0\n` +
    `keep=" ${safeKeep.join(" ")} "\n` +
    // The release the current link names stays, whatever the lists say: after a
    // rollback the live release is not the newest, and a preview deploy's prune
    // passes no production currentReleaseId at all.
    `live=$(readlink -- ${shellQuote(currentLink(home, slug))} 2>/dev/null || true)\n` +
    `for d in */; do\n` +
    `  d=\${d%/}\n` +
    `  [ -d "$d" ] || continue\n` +
    `  if [[ "$d" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] && [[ "$keep" != *" $d "* ]] && [[ "\${live##*/}" != "$d" ]]; then\n` +
    `    rm -rf -- "$d"; echo "Removed old release \${d:0:8}"\n` +
    (dockerImages
      ? `    if command -v docker >/dev/null 2>&1; then docker rmi -- ${shellQuote(imageRepo)}:"\${d:0:8}" ${shellQuote(imageRepo)}:"pv-\${d:0:8}" >/dev/null 2>&1 || true; fi\n`
      : ``) +
    `  fi\n` +
    `done\n` +
    // Also matches "<archive>.partial", the name an upload uses until it finishes, so an interrupted upload is removed.
    `rm -f ${shellQuote(projectDir(home, slug))}/incoming/*.tar.gz* 2>/dev/null || true\n`
  );
}

/** Stop and remove a preview service and its release folder. */
export function removePreview(args: {
  home: string;
  slug: string;
  releaseId: string;
  unit: string;
  unitDir: string;
  /** Container projects: the preview's container and image go with the service and folder. */
  docker?: boolean;
  /** Short hash of the server id; isolates same-slug projects from other accounts. */
  scope?: string;
}) {
  const container = dockerContainerName(args.slug, { releaseId: args.releaseId }, args.scope);
  return (
    SH_MARKER_HELPERS + removeOwnUnit(args.unitDir, args.unit, args.slug, args.scope) +
    // The preview's container and image go with its folder; volumes are never touched here.
    // Docker is only touched when the project itself deploys through it.
    (args.docker
      ? `if command -v docker >/dev/null 2>&1; then\n` +
        `  docker rm -f -- ${shellQuote(container)} ${shellQuote(setAsideName(container))} >/dev/null 2>&1 || true\n` +
        `  docker rmi -- ${shellQuote(dockerImageTag(args.slug, args.releaseId, true, args.scope))} >/dev/null 2>&1 || true\n` +
        `fi\n`
      : ``) +
    `p=${shellQuote(projectDir(args.home, args.slug))}\n` +
    `if ${args.scope ? `egg_dir_managed "$p" ${shellQuote(args.scope)}` : `egg_dir_managed "$p"`}; then\n` +
    `  if [[ ${shellQuote(args.releaseId)} =~ ^[0-9a-f-]{36}$ ]]; then rm -rf ${shellQuote(releaseDir(args.home, args.slug, args.releaseId))}; rm -f ${shellQuote(envFileOf(args.home, args.slug, args.releaseId))}; fi\n` +
    `elif [ -e "$p" ] || [ -L "$p" ]; then echo ${shellQuote(`Project folder ${projectDir(args.home, args.slug)} was not created by Egg, so it was left alone.`)} >&2; exit ${NOT_OURS_EXIT}; fi\n`
  );
}

/** Remove only a unit marked for this project; host-global unit names can collide across projects.
 * Requires `SH_MARKER_HELPERS` in the generated script. */
export function removeOwnUnit(unitDir: string, unit: string, project?: string, scope?: string) {
  const file = shellQuote(`${unitDir}/${unit}`);
  const failure = 45;
  const matcher = project === undefined
    ? `egg_unit_marked ${file}`
    : scope === undefined
      ? `egg_unit_ours ${file} ${shellQuote(project)}`
      : `egg_unit_ours ${file} ${shellQuote(project)} ${shellQuote(scope)}`;
  const ours = `if ${matcher}; then\n`;
  const foreign = project === undefined
    ? `elif [ -e ${file} ] || [ -L ${file} ]; then echo ${shellQuote(`${unit} was not created by Egg, so it was left alone.`)} >&2; exit ${NOT_OURS_EXIT}; fi\n`
    : `elif egg_unit_marked ${file}; then echo ${shellQuote(`${unit} was created by Egg for another project, so it was left alone.`)} >&2; exit ${NOT_OURS_EXIT}\n` +
      `elif [ -e ${file} ] || [ -L ${file} ]; then echo ${shellQuote(`${unit} was not created by Egg, so it was left alone.`)} >&2; exit ${NOT_OURS_EXIT}; fi\n`;
  return (
    ours +
    `  systemctl stop ${shellQuote(unit)} >/dev/null 2>&1 || { echo ${shellQuote(`Could not stop ${unit}; it was left in place.`)} >&2; exit ${failure}; }\n` +
    `  if systemctl is-active --quiet ${shellQuote(unit)}; then echo ${shellQuote(`Could not stop ${unit}; it is still active and was left in place.`)} >&2; exit ${failure}; fi\n` +
    `  systemctl disable ${shellQuote(unit)} >/dev/null 2>&1 || { echo ${shellQuote(`Could not disable ${unit}; it was left in place.`)} >&2; exit ${failure}; }\n` +
    `  rm -f -- ${file} || { echo ${shellQuote(`Could not remove ${unit}; its file was left in place.`)} >&2; exit ${failure}; }\n` +
    `  systemctl daemon-reload >/dev/null 2>&1 || { echo ${shellQuote(`Could not reload systemd after removing ${unit}.`)} >&2; exit ${failure}; }\n` +
    foreign
  );
}

/** Remove a whole project from the server: service, releases, data. */
export function removeProject(args: {
  home: string;
  slug: string;
  unit: string;
  unitDir: string;
  deleteData: boolean;
  /** Container projects: their containers, images and networks go with the rest. */
  docker?: boolean;
  /** Short hash of the server id; isolates same-slug projects from other accounts. */
  scope?: string;
}) {
  const p = projectDir(args.home, args.slug);
  // The folder is only touched when Egg made it: a user's own checkout
  // at the same path is never deleted, with or without "delete data".
  const remove = args.deleteData
    ? `rm -rf ${shellQuote(p)}`
    : `rm -rf ${shellQuote(`${p}/releases`)} ${shellQuote(`${p}/incoming`)} ${shellQuote(`${p}/current`)} ${shellQuote(envDir(args.home, args.slug))} ${shellQuote(currentEnvLink(args.home, args.slug))} || exit 45\n${removeManagedDownloadCache(p)}`;
  return (
    SH_MARKER_HELPERS +
    removeOwnUnit(args.unitDir, args.unit, args.slug, args.scope) +
    // Containers, images and networks this project's names own. Volumes stay.
    (args.docker ? dockerTeardownLines(args.slug, args.scope) : ``) +
    `if ${args.scope ? `egg_dir_managed ${shellQuote(p)} ${shellQuote(args.scope)}` : `egg_dir_managed ${shellQuote(p)}`}; then\n${remove}\nelif [ -e ${shellQuote(p)} ] || [ -L ${shellQuote(p)} ]; then echo ${shellQuote(`${p} was not created by Egg, so it was left alone.`)} >&2; exit ${NOT_OURS_EXIT}; fi\n`
  );
}

/** Destructive cleanup requires explicit ownership markers and a confirmed stop. */
export function cleanupOwnedProject(args: { home: string; slug: string; units: string[]; unitDir: string; docker?: boolean; scope?: string }) {
  const folder = projectDir(args.home, args.slug);
  // The folder marker carries the scope; a same-slug project from another account fails this check.
  const folderScope = args.scope
    ? `[ "$(cat ${shellQuote(`${folder}/${FOLDER_MARKER}`)} 2>/dev/null || true)" = ${shellQuote(args.scope)} ]`
    : `[ -f "$d/${FOLDER_MARKER}" ]`;
  return HEAD + SH_MARKER_HELPERS +
    `d=${shellQuote(folder)}\n` +
    `if [ -e "$d" ] || [ -L "$d" ]; then [ -d "$d" ] && [ ! -L "$d" ] && [ -f "$d/.egg-managed" ] && [ ! -L "$d/.egg-managed" ] && ${folderScope} || { echo 'Project folder ownership cannot be verified; nothing was deleted.' >&2; exit 44; }; fi\n` +
    args.units.map((unit) => {
      const file = shellQuote(`${args.unitDir}/${unit}`);
      const ours = args.scope === undefined
        ? `egg_unit_ours ${file} ${shellQuote(args.slug)}`
        : `egg_unit_ours ${file} ${shellQuote(args.slug)} ${shellQuote(args.scope)}`;
      return `if [ -e ${file} ] || [ -L ${file} ]; then ${ours} || { echo 'Service ownership cannot be verified; nothing was deleted.' >&2; exit 44; }; fi\n`;
    }).join("") +
    args.units.map((unit) => {
      const file = shellQuote(`${args.unitDir}/${unit}`);
      return `if [ -e ${file} ]; then systemctl stop ${shellQuote(unit)} || exit 45; if systemctl is-active --quiet ${shellQuote(unit)}; then echo 'Service is still active; cleanup stopped.' >&2; exit 45; fi; systemctl disable ${shellQuote(unit)} || exit 45; rm -f -- ${file} || exit 45; fi\n`;
    }).join("") +
    `systemctl daemon-reload || exit 45\n` +
    // Containers, images and networks this project's names own. Volumes stay, with the warning below.
    (args.docker ? dockerTeardownLines(args.slug, args.scope) : ``) +
    `if [ -d "$d" ]; then rm -rf -- "$d/releases" "$d/incoming" "$d/env"; rm -f -- "$d/current" "$d/current.new" "$d/current.env" "$d/current.env.new";\n${removeManagedDownloadCache(folder)}fi\n` +
    `echo 'EGG_CLEANUP_WARNING: Shared application data was preserved. Remove it manually only after making a backup.'\n`;
}

/** `skip` lines are read on top of the page: the newest ones, which an earlier page already showed. */
export function runtimeLogs(unit: string, lines: number, since?: string, until?: number, skip = 0) {
  return journalTail(unit, Math.max(1, Math.min(lines, 1000)) + Math.max(0, Math.min(skip, 99_999)), since, until);
}

/** Printed alone on a line between the two halves of `logsAround`. Journal output starts with a time or a space. */
export const LOGS_AROUND_SPLIT = "EGG_LOGS_AROUND";

/**
 * The last `lines` entries up to a moment, then the first `lines` after it. Times are milliseconds since the
 * epoch, passed as `@seconds`: older systemd releases do not read ISO 8601.
 */
export function logsAround(unit: string, lines: number, sinceMs: number, atMs: number, untilMs: number) {
  const time = (ms: number, micros = "") => shellQuote(`@${Math.floor(ms / 1000)}.${String(Math.floor(ms % 1000)).padStart(3, "0")}${micros}`);
  const read = `journalctl -u ${shellQuote(unit)} --no-pager -o short-iso`;
  return (
    `${read} -n ${Number(lines)} --since ${time(sinceMs)} --until ${time(atMs)} 2>&1 || true\n` +
    `echo ${LOGS_AROUND_SPLIT}\n` +
    `{ ${read} --since ${time(atMs, "001")} --until ${time(untilMs)} 2>&1 || true; } | head -n ${Number(lines)}\n`
  );
}

/** Read systemd, uptime, and health-path status without changing the service; failures still yield a report. */
export function serviceStatus(args: {
  unit: string;
  port: number | null;
  path: string;
  /** How long the request to the health path may take. */
  requestTimeoutSeconds?: number;
  /** Optional generated Egg `current` link and its exact releases directory. */
  currentLink?: string;
  releaseRoot?: string;
}) {
  const path = args.path.startsWith("/") ? args.path : `/${args.path}`;
  const releaseProbe = args.currentLink && args.releaseRoot
    ? `read_egg_release() {\n` +
      `  local target release\n` +
      `  [ -L ${shellQuote(args.currentLink)} ] || return 1\n` +
      `  target=$(readlink -- ${shellQuote(args.currentLink)} 2>/dev/null) || return 1\n` +
      `  case "$target" in ${shellQuote(`${args.releaseRoot}/`)}*) ;; *) return 1 ;; esac\n` +
      `  release=$(basename -- "$target")\n` +
      `  [ "$target" = ${shellQuote(args.releaseRoot)}"/$release" ] && [ -d "$target" ] && [ ! -L "$target" ] || return 1\n` +
      `  [[ "$release" =~ ^${UUID_RE}$ ]] || return 1\n` +
      `  printf '%s\\n' "$release"\n` +
      `}\nrelease_before=$(read_egg_release 2>/dev/null || true)\n`
    : "";
  const releaseResult = args.currentLink && args.releaseRoot
    ? `release_after=$(read_egg_release 2>/dev/null || true)\n` +
      `if [ -n "$release_before" ] && [ "$release_before" = "$release_after" ]; then echo "EGG_RELEASE=$release_before"; else echo "EGG_RELEASE="; fi\n`
    : "";
  return (
    `unit=${shellQuote(args.unit)}\nport=${Number(args.port)}\npath=${shellQuote(path)}\n` +
    releaseProbe +
    `state=$(systemctl is-active "$unit" 2>/dev/null || true)\n` +
    `echo "EGG_ACTIVE=$state"\n` +
    `systemctl show "$unit" -p LoadState -p ActiveState -p SubState -p MainPID -p NRestarts -p InvocationID ` +
    `-p Result -p ExecMainCode -p ExecMainStatus ` +
    `-p MemoryCurrent -p CPUUsageNSec -p ActiveEnterTimestampMonotonic 2>/dev/null | sed 's/^/EGG_/' || true\n` +
    `echo "EGG_RESULT=$(systemctl show "$unit" -p Result --value 2>/dev/null || true)"\n` +
    `echo "EGG_UPTIME=$(cut -d' ' -f1 /proc/uptime 2>/dev/null || true)"\n` +
    (args.port === null ? "" : `if command -v curl >/dev/null 2>&1; then\n` +
    `  echo "EGG_HTTP=$(curl -s -o /dev/null -w '%{http_code} %{time_total}' --max-time ${Number(args.requestTimeoutSeconds ?? 3)} "http://127.0.0.1:$port$path" || true)"\n` +
    `fi\n`) +
    releaseResult +
    // When the unit is failed, hand over a bounded final journal window so Egg
    // can keep a durable crash snapshot. Read last so nothing after it can be
    // mistaken for probe output; the reader stops trusting EGG_ keys here.
    `if [ "$state" = failed ]; then\n` +
    `  echo EGG_CRASH_BEGIN\n` +
    `  journalctl -u "$unit" -n 40 --no-pager -o short-iso 2>/dev/null | cut -c1-2000 || true\n` +
    `  echo EGG_CRASH_END\n` +
    `fi\n` +
    `true\n`
  );
}

// ---------------------------------------------------------------- Docker modes
//
// Docker workloads keep systemd as their service manager: the unit runs
// `docker start -a <container>`, so Restart, the journal logs, the active
// check and the restart counter all keep working through the same machinery.
// The container itself is created before activation and only then swapped in
// under the name the unit expects.

/** A container name is lowercase and accepts letters, digits, dots, underscores and hyphens. */
const DOCKER_NAME = /^[a-z0-9][a-z0-9_.-]*$/;

/** The container the unit of a project (or one of its previews) starts. */
export function dockerContainerName(slug: string, preview?: { releaseId: string }, scope?: string) {
  const base = scopedSlug(slug, scope);
  const name = preview ? `egg-${base}-pv-${preview.releaseId.slice(0, 8)}` : `egg-${base}`;
  if (!DOCKER_NAME.test(name)) throw new Error("The container name is not valid.");
  return name;
}

/** Where a switch parks the old container. A slug cannot contain a dot, so no project's container has this name. */
export const setAsideName = (container: string) => `${container}.previous`;

/** Every release builds its own image, so a rollback re-runs the old one and pruning removes the rest. */
export function dockerImageTag(slug: string, releaseId: string, preview = false, scope?: string) {
  const tag = `${preview ? "pv-" : ""}${releaseId.slice(0, 8)}`;
  const name = `egg-${scopedSlug(slug, scope)}`;
  if (!DOCKER_NAME.test(name) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(tag)) throw new Error("The image name is not valid.");
  return `${name}:${tag}`;
}

/** The Compose project name: aux services, networks and named volumes are prefixed with it. */
export function dockerComposeProjectName(slug: string, scope?: string) {
  const name = `egg-${scopedSlug(slug, scope)}`;
  if (!DOCKER_NAME.test(name)) throw new Error("The Compose project name is not valid.");
  return name;
}

/** The unit file of a Docker workload: systemd runs the container and keeps it running. */
export function dockerUnitFile(args: { slug: string; description: string; container: string; scope?: string }) {
  if (!DOCKER_NAME.test(args.container)) throw new Error("The container name is not valid.");
  return (
    ownershipMarker(args.slug, args.scope) +
    `[Unit]\nDescription=${args.description.replace(/[\r\n]/g, " ")}\nAfter=docker.service\nWants=docker.service\n\n` +
    `[Service]\nType=simple\n` +
    // `docker start -a` streams the container's output into the unit's journal.
    `ExecStart=/bin/bash -lc ${JSON.stringify(systemdEscape(`exec docker start -a ${args.container}`))}\n` +
    `Restart=always\nRestartSec=3\n` +
    // The kernel takes a build (which runs at +500) before this app.
    `OOMScoreAdjust=${APP_OOM_SCORE_ADJUST}\n\n` +
    `[Install]\nWantedBy=multi-user.target\n`
  );
}

/** A multiline value is handed to the Docker CLI in its environment, where these names would change the CLI or bash. */
const HOST_SENSITIVE_ENV = /^(?:DOCKER_.*|LD_.*|PATH|HOME|UID|EUID|PPID|BASHOPTS|SHELLOPTS|BASH_VERSINFO)$/;

/**
 * How each variable reaches the container unchanged. `docker create --env-file` takes a line literally
 * (quotes, backslashes, `$`, `#` and spaces included) but cannot hold a line break, so a multiline value
 * is set for the CLI only and named with `-e`. Throws when a value cannot be passed at all.
 */
export function dockerEnv(env: Record<string, string>) {
  const lines: string[] = [];
  const inherited: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(env)) {
    if (!ENV_KEY.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
    if (value === "") continue;
    if (value.includes("\0")) throw new Error(`The environment variable ${key} contains a NUL character.`);
    if (!/[\r\n]/.test(value)) lines.push(`${key}=${value}`);
    else if (HOST_SENSITIVE_ENV.test(key)) {
      throw new Error(`The environment variable ${key} has more than one line, which Egg cannot pass to a Docker container under that name.`);
    } else inherited.push([key, value]);
  }
  return { lines, inherited };
}

/** A fully quoted `docker create` command for one release. The image is built from this release's source. */
export function dockerCreateCommand(a: {
  container: string;
  image: string;
  /** The release's variables, with their exact values. */
  env: Record<string, string>;
  hostPort: number | null;
  containerPort: number | null;
  portMappings?: Array<{ hostPort: number; containerPort: number; protocol: "TCP" | "UDP" }>;
  /** Aux services from the Compose file are reached on this network. */
  network?: string | null;
  /** Named volumes of the main Compose service, under their Compose project prefix. */
  volumes?: string[];
  /** Runtime memory ceiling for the app container, in MB. */
  memoryMb?: number;
  /** Runtime CPU ceiling for the app container, in cores. */
  cpus?: number;
  /** Maximum number of processes the app container may create. */
  pidsLimit?: number;
  /** A one-off shell command: the image entrypoint is replaced by `sh -lc`, as a job runs in a container. */
  shellCommand?: string;
}) {
  if (!DOCKER_NAME.test(a.container)) throw new Error("The container name is not valid.");
  const portMappings = a.portMappings ?? (a.hostPort != null && a.containerPort != null
    ? [{ hostPort: a.hostPort, containerPort: a.containerPort, protocol: "TCP" as const }]
    : []);
  for (const mapping of portMappings) {
    if (!Number.isInteger(mapping.hostPort) || mapping.hostPort < 1 || mapping.hostPort > 65535 ||
      !Number.isInteger(mapping.containerPort) || mapping.containerPort < 1 || mapping.containerPort > 65535) {
      throw new Error("A port mapping is outside the valid range.");
    }
  }
  const primaryContainerPort = portMappings[0]?.containerPort ?? a.containerPort;
  const { lines, inherited } = dockerEnv(a.env);
  const limits = [
    ...(Number.isFinite(a.memoryMb) && Number(a.memoryMb) > 0 ? [`--memory=${Math.floor(Number(a.memoryMb))}m`] : []),
    ...(Number.isFinite(a.cpus) && Number(a.cpus) > 0 ? [`--cpus=${Math.max(0.1, Number(Number(a.cpus).toFixed(2)))}`] : []),
    ...(Number.isFinite(a.pidsLimit) && Number(a.pidsLimit) > 0 ? [`--pids-limit=${Math.floor(Number(a.pidsLimit))}`] : []),
    "--security-opt=no-new-privileges",
  ];
  const args = [
    "docker", "create",
    // systemd owns the restarts; docker's own policy stays out of the way.
    "--restart=no",
    ...limits,
    ...portMappings.flatMap((mapping) => [
      "-p",
      `127.0.0.1:${mapping.hostPort}:${mapping.containerPort}${mapping.protocol === "UDP" ? "/udp" : ""}`,
    ]),
    ...(primaryContainerPort != null ? ["-e", `PORT=${primaryContainerPort}`, "-e", "HOST=0.0.0.0"] : []),
    ...inherited.flatMap(([key]) => ["-e", key]),
    ...(a.volumes ?? []).flatMap((v) => ["-v", v]),
    ...(a.network ? ["--network", a.network] : []),
    "--name", a.container,
    ...(a.shellCommand === undefined ? [] : ["--entrypoint", "sh"]),
    a.image,
    ...(a.shellCommand === undefined ? [] : ["-lc", a.shellCommand]),
  ];
  // bash's own printf and assignments: no value appears in a process's arguments or in a new file.
  const assignments = inherited.map(([key, value]) => `${key}=${shellQuote(value)} `).join("");
  const envFile = lines.length > 0 ? ` --env-file <(printf '%s\\n' ${lines.map(shellQuote).join(" ")})` : "";
  const [docker, create, ...rest] = args.map(shellQuote);
  return `${assignments}${docker} ${create}${envFile} ${rest.join(" ")}`;
}

/** Update the runtime limits of a running container without recreating it. */
export function dockerUpdateLimitsCommand(a: {
  container: string;
  memoryMb?: number;
  cpus?: number;
  pidsLimit?: number;
}): string {
  if (!DOCKER_NAME.test(a.container)) throw new Error("The container name is not valid.");
  const limits = [
    ...(Number.isFinite(a.memoryMb) && Number(a.memoryMb) > 0 ? [`--memory=${Math.floor(Number(a.memoryMb))}m`] : []),
    ...(Number.isFinite(a.cpus) && Number(a.cpus) > 0 ? [`--cpus=${Math.max(0.1, Number(Number(a.cpus).toFixed(2)))}`] : []),
    ...(Number.isFinite(a.pidsLimit) && Number(a.pidsLimit) > 0 ? [`--pids-limit=${Math.max(1, Math.floor(Number(a.pidsLimit)))}`] : []),
  ];
  return ["docker", "update", "--restart=no", ...limits, a.container].join(" ");
}

/** Swap in a new container, keeping the old one under another name until the new one holds the live name. */
export function dockerActivationScript(a: {
  unit: string;
  container: string;
  candidate: string;
  create: string;
  /** Marked current as a native switch does (not for previews): scheduled jobs and status checks read the links. */
  release?: { home: string; slug: string; releaseId: string };
  /** Extra networks the new container joins before it starts, such as a linked database's. */
  networks?: string[];
}) {
  if (!DOCKER_NAME.test(a.container) || !DOCKER_NAME.test(a.candidate)) throw new Error("The container name is not valid.");
  if ((a.networks ?? []).some((n) => !DOCKER_NAME.test(n))) throw new Error("A network name is not valid.");
  // dockerCreateCommand() shell-quotes every argument, so the flag is emitted as '--name', not --name.
  // Matching the unquoted form silently no-ops and stages the live container's name instead of the
  // candidate, which makes every activation fail. Match the quoted pair and fail closed if absent.
  const nameArg = `${shellQuote("--name")} ${shellQuote(a.container)}`;
  const candidateArg = `${shellQuote("--name")} ${shellQuote(a.candidate)}`;
  if (!a.create.includes(nameArg)) throw new Error("The create command does not stage a container name.");
  const createCandidate = a.create.replace(nameArg, candidateArg);
  const live = shellQuote(a.container);
  const next = shellQuote(a.candidate);
  const old = shellQuote(setAsideName(a.container));
  const exists = (name: string) => `docker container inspect ${name} >/dev/null 2>&1`;
  const point = (link: string, target: string) =>
    `ln -sfn ${shellQuote(target)} ${shellQuote(`${link}.new`)}\nmv -Tf ${shellQuote(`${link}.new`)} ${shellQuote(link)}\n`;
  const r = a.release;
  const markCurrent = r
    ? point(currentLink(r.home, r.slug), releaseDir(r.home, r.slug, r.releaseId)) +
      point(currentEnvLink(r.home, r.slug), envFileOf(r.home, r.slug, r.releaseId))
    : "";
  return (
    HEAD +
    `command -v docker >/dev/null 2>&1 || { echo "Docker is not available on this container." >&2; exit 1; }\n` +
    // A switch interrupted between its two renames leaves the app only under the set-aside name.
    `if ! ${exists(live)} && ${exists(old)}; then\n` +
    `  docker rename ${old} ${live} >/dev/null 2>&1 || { echo "The container set aside by an interrupted switch could not be restored." >&2; exit 1; }\n` +
    `fi\n` +
    // A switch that was interrupted can leave the candidate behind, and its name would block every later one.
    `docker rm -f -- ${next} >/dev/null 2>&1 || true\n` +
    `if ! ${createCandidate} >/dev/null 2>&1; then\n` +
    `  echo "The image of this release could not create its container." >&2; exit 1;\n` +
    `fi\n` +
    (a.networks ?? []).map((n) =>
      `if ! docker network connect ${shellQuote(n)} ${shellQuote(a.candidate)} >/dev/null 2>&1; then\n` +
      `  docker rm -f -- ${shellQuote(a.candidate)} >/dev/null 2>&1 || true\n` +
      `  echo ${shellQuote(`The app could not join the database network ${n}, so the old container was kept. Start the database, or unlink it, and deploy again.`)} >&2; exit 1;\n` +
      `fi\n`).join("") +
    // The old container keeps running while it is set aside, so a failed swap needs no restart.
    // Remembered here, not asked again: a daemon that stops answering must not look like "nothing to restore".
    `set_aside=\n` +
    `if ${exists(live)}; then\n` +
    `  docker rm -f -- ${old} >/dev/null 2>&1 || true\n` +
    `  if ! docker rename ${live} ${old} >/dev/null 2>&1; then\n` +
    `    docker rm -f -- ${next} >/dev/null 2>&1 || true\n` +
    `    echo ${shellQuote(`The old container could not be set aside, so nothing was switched. If ${setAsideName(a.container)} is left over, remove it.`)} >&2; exit 1;\n` +
    `  fi\n` +
    `  set_aside=1\n` +
    `fi\n` +
    `if ! docker rename ${next} ${live} >/dev/null 2>&1; then\n` +
    `  if [ -n "$set_aside" ] && ! docker rename ${old} ${live} >/dev/null 2>&1; then\n` +
    `    echo "The new container could not be swapped in. The old one is still set aside; deploy again to restore it." >&2; exit 1;\n` +
    `  fi\n` +
    `  docker rm -f -- ${next} >/dev/null 2>&1 || true\n` +
    `  echo "The new container could not be swapped in, so nothing was switched." >&2; exit 1;\n` +
    `fi\n` +
    // The old one must give up its port before the new one starts.
    `if [ -n "$set_aside" ] && ! docker rm -f -- ${old} >/dev/null 2>&1 && ! docker stop -- ${old} >/dev/null 2>&1; then\n` +
    `  if docker rename ${live} ${next} >/dev/null 2>&1 && docker rename ${old} ${live} >/dev/null 2>&1; then\n` +
    `    docker rm -f -- ${next} >/dev/null 2>&1 || true\n` +
    `    echo "The old container could not be stopped, so nothing was switched." >&2; exit 1;\n` +
    `  fi\n` +
    `  echo "The old container could not be stopped, and the switch could not be undone. Check the containers before deploying again." >&2; exit 1;\n` +
    `fi\n` +
    markCurrent +
    `systemctl restart ${shellQuote(a.unit)} || { echo "The service did not restart." >&2; exit 1; }\n` +
    `echo "Switched to the new container and restarted"\n`
  );
}

/** Start the Compose file's aux services detached. The main service runs as the project's own container. */
export function dockerComposeUpScript(a: { composeFile: string; project: string; services: string[] }) {
  if (a.services.length === 0) return "true\n";
  return (
    HEAD +
    `command -v docker >/dev/null 2>&1 || { echo "Docker is not available on this container." >&2; exit 1; }\n` +
    `if ! docker compose -f ${shellQuote(a.composeFile)} -p ${shellQuote(a.project)} up -d --remove-orphans ${a.services.map(shellQuote).join(" ")}; then\n` +
    `  echo "The Compose services could not be started." >&2; exit 1;\n` +
    `fi\n`
  );
}

/** Use Docker's resolved Compose output for both validation and deployment so interpolation cannot diverge. */
export function dockerComposeConfigScript(a: { composeFile: string; canonical: string; json: string; project: string }) {
  if (!DOCKER_NAME.test(a.project)) throw new Error("The Compose project name is not valid.");
  return (
    `set -euo pipefail\n` +
    `command -v docker >/dev/null 2>&1 || { echo "Docker is not available on this container." >&2; exit 1; }\n` +
    // The explicit project name makes the resolved volume names Egg's own
    // `egg-<slug>_<key>` ones; anything else in the resolved output is a
    // hand-written name and must be refused by validation.
    `docker compose -p ${shellQuote(a.project)} -f ${shellQuote(a.composeFile)} config > ${shellQuote(a.canonical)} 2>/dev/null\n` +
    `docker compose -p ${shellQuote(a.project)} -f ${shellQuote(a.composeFile)} config --format json > ${shellQuote(a.json)} 2>/dev/null\n` +
    `chmod 600 ${shellQuote(a.canonical)} ${shellQuote(a.json)}\n` +
    // The canonical YAML is what later commands run. Refuse parser-level escape
    // hatches there even though the JSON is the form Egg validates.
    `if grep -qE '(^|:[[:space:]]+|-[[:space:]]+)!{1,2}[a-zA-Z]|(^|:[[:space:]]+|-[[:space:]]+)[&*][a-zA-Z0-9_-]+|^[[:space:]]*<<[[:space:]]*:' ${shellQuote(a.canonical)}; then echo 'The Compose file uses YAML tags, anchors or merge keys, which Egg does not allow.' >&2; exit 1; fi\n`
  );
}

/** Write registry credentials to a mode-600 Docker config for this deploy. The secret stays off the
 * command line and logs, and a failed build removes the config with its release. */
export function dockerAuthConfigScript(a: { dir: string; configJson: string }) {
  return (
    `set -euo pipefail\n` +
    `rm -rf ${shellQuote(a.dir)}\n` +
    `mkdir -p ${shellQuote(a.dir)}\n` +
    `(umask 077 && printf '%s' ${shellQuote(a.configJson)} > ${shellQuote(`${a.dir}/config.json`)})\n`
  );
}

/** Remove a project's containers, images and Compose network. Volumes stay.
 * A name alone does not prove ownership: the live container of a project called `<slug>-<scope>-pv` reads like a
 * preview of `<slug>`. So a container matched by name must also run an image from this project's repository. */
export function dockerTeardownLines(slug: string, scope?: string) {
  const name = `egg-${scopedSlug(slug, scope)}`;
  if (!DOCKER_NAME.test(name)) throw new Error("The container name is not valid.");
  // The name is already validated above. It is still quoted for the shell, and its dots are escaped
  // so grep matches the literal name rather than any character.
  const pattern = name.replace(/\./g, "\\.");
  const composeFilter = shellQuote(`label=com.docker.compose.project=${name}`);
  return (
    `if command -v docker >/dev/null 2>&1; then\n` +
    `  for c in $(docker ps -aq --filter ${composeFilter} 2>/dev/null); do docker rm -f -- "$c" >/dev/null 2>&1 || true; done\n` +
    // No -q here: Docker ignores --format with it and prints ids, which no name pattern matches.
    `  for c in $(docker ps -a --format '{{.Names}}' 2>/dev/null | grep -E ${shellQuote(`^${pattern}(-pv-[0-9a-f]{8})?(\\.previous)?$`)} || true); do\n` +
    `    case "$(docker container inspect --format '{{.Config.Image}}' "$c" 2>/dev/null)" in ${shellQuote(`${name}:`)}*) docker rm -f -- "$c" >/dev/null 2>&1 || true ;; esac\n` +
    `  done\n` +
    `  for i in $(docker images --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | grep -E ${shellQuote(`^${pattern}:`)} || true); do docker rmi -- "$i" >/dev/null 2>&1 || true; done\n` +
    `  docker network rm -- ${shellQuote(`${name}_default`)} >/dev/null 2>&1 || true\n` +
    `  echo "EGG_CLEANUP_WARNING: Docker volumes of this project were preserved. Remove them manually only after making a backup."\n` +
    `fi\n`
  );
}
