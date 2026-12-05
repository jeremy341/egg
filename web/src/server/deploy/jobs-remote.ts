import { shellQuote } from "@/server/ssh/connection";
import { toOnCalendar, type Schedule } from "@/lib/cron-schedule";
import { SH_MARKER_HELPERS, UNIT_MARKER, UNIT_PREFIX, currentEnvLink, currentLink, scopedSlug } from "@/server/deploy/layout";
import { NOT_OURS_EXIT, SH_ENV_HELPERS, migrateEnvCall, removeOwnUnit, systemdEscape } from "@/server/deploy/remote";

/**
 * Scheduled jobs on the container: a systemd timer starts a oneshot service,
 * which runs the command inside the project's current release.
 *
 * Both unit files carry the same ownership marker as the app's service, so a
 * job never replaces a unit someone else wrote and is removed with the project.
 * Every interpolated value is shell-quoted, the schedule reaches the file only
 * as digits, day names and a validated IANA zone (see toOnCalendar), and each
 * command is escaped for systemd the way the app's start command is.
 */

const HEAD = "set -euo pipefail\n";

/**
 * Unit names use the first eight hex characters of the job id, so two jobs can
 * collide on a name. The full job id in the marker decides which job owns the
 * file. Install refuses a unit owned by another job of this project; it may
 * still rewrite a unit we marked before jobs carried a `job=`, as before, so a
 * pre-upgrade job upgrades to the owning marker on its next save. Removal and
 * running require an exact `job=` match (a pre-upgrade project-marked unit
 * counts as this project's), so one job can never stop, delete or start
 * another job's units under a colliding name. A file with more than one
 * marker line belongs to no one and is always refused; trailing whitespace
 * after the id does not break a reinstall.
 */
const JOB_OWNERSHIP_HELPER =
  `egg_job_markers() { local f="$1"; grep -cE "^${UNIT_MARKER} " -- "$f" 2>/dev/null || return 0; }\n` +
  `egg_unit_is_job() { local f="$1" slug="$2" id="$3" scope="\${4-}" line ms; ` +
  `[ "$(egg_job_markers "$f")" -le 1 ] || return 1; ` +
  `line=$(grep -m1 '^${UNIT_MARKER} project=' -- "$f" 2>/dev/null) || return 1; ` +
  `printf '%s\\n' "$line" | grep -qE "^${UNIT_MARKER} project="$slug" job="$id"( |\\$)" && return 0; ` +
  // A pre-job unit carries only project=, with no job= field at all. A marker
  // naming a different job must never be treated as this project's.
  `printf '%s\\n' "$line" | grep -qE "^${UNIT_MARKER} project="$slug"[[:space:]]*\\$" || return 1; ` +
  `if [ -n "$scope" ]; then ms=$(printf '%s\\n' "$line" | sed -nE 's/.* scope=([^ ]+).*/\\1/p'); [ "$ms" = "$scope" ] || return 1; fi; ` +
  `return 0; }\n` +
  `egg_job_unit_free() { local f="$1" slug="$2" id="$3" scope="\${4-}"; ` +
  `grep -qE "^${UNIT_MARKER} project="$slug" job=" -- "$f" 2>/dev/null || return 0; ` +
  `egg_unit_is_job "$f" "$slug" "$id" "$scope"; }\n`;

/** Exit code when the project has no release yet, so there is nothing to run a job in. */
export const NO_RELEASE_EXIT = 31;
/** Exit code when the job's service is not installed on the container. */
export const NOT_INSTALLED_EXIT = 32;
/** The remote systemd parser or its time-zone database cannot verify the requested zone. */
export const TIME_ZONE_UNSUPPORTED_EXIT = 33;

/** The requested invocation is no longer the one systemd has active. */
export const JOB_RUN_CHANGED_EXIT = 34;
/** The requested invocation is no longer active. */
export const JOB_RUN_FINISHED_EXIT = 35;

/** A job runs for at most this long before systemd stops it. */
export const JOB_TIMEOUT_SECONDS = 30 * 60;

export const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** systemd's 128-bit InvocationID, which is unique for each service activation. */
export const JOB_RUN_ID = /^[0-9a-f]{32}$/;

/** The two unit names for a job. The short id keeps them readable and the marker keeps them safe. */
export function jobUnits(slug: string, jobId: string, scope?: string) {
  if (!JOB_ID.test(jobId)) throw new Error("Not a job id.");
  const base = `${UNIT_PREFIX}${scopedSlug(slug, scope)}-job-${jobId.slice(0, 8)}`;
  return { service: `${base}.service`, timer: `${base}.timer` };
}

/** A name that is safe to put in a unit's description. */
export const JOB_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;

/**
 * A job of a container project runs inside its running container. The command
 * is quoted for the unit's login shell, so nothing in it is expanded before
 * `sh -lc` reads it inside the container: variables and command substitution
 * are the container's own, not the container host's.
 */
export function dockerJobCommand(args: { slug: string; containerPort: number; command: string; scope?: string }) {
  return `docker exec -e PORT=${Number(args.containerPort)} ${shellQuote(`egg-${scopedSlug(args.slug, args.scope)}`)} sh -lc ${shellQuote(args.command)}`;
}

export function jobServiceFile(args: {
  slug: string;
  jobId: string;
  name: string;
  home: string;
  /** Legacy one-command form. New callers should pass `steps`. */
  command?: string;
  /** Ordered commands, executed by repeated ExecStart lines in one oneshot service. */
  steps?: string[];
  /** Extra PATH entries, such as the Python venv. */
  pathPrefix?: string;
  /** Short hash of the server id; isolates same-slug projects from other accounts. */
  scope?: string;
}) {
  const link = currentLink(args.home, args.slug);
  const envFile = currentEnvLink(args.home, args.slug);
  const path = args.pathPrefix
    ? `Environment=PATH=${args.pathPrefix}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n`
    : "";
  const marker = `${UNIT_MARKER} project=${args.slug} job=${args.jobId}${args.scope ? ` scope=${args.scope}` : ""}\n`;
  const commands = args.steps ?? (args.command === undefined ? [] : [args.command]);
  if (commands.length === 0) throw new Error("A scheduled job needs at least one command step.");
  // systemd sets INVOCATION_ID for every activation, whether the timer or a
  // manual start caused it. These short tagged journal records make even a
  // silent command discoverable and retain its actual result. The leading '-'
  // keeps logging support from preventing the job itself from running.
  const runTag = `egg-job-run-${args.jobId}`;
  return (
    marker +
    `[Unit]\nDescription=Egg job: ${args.name} (${args.slug})\nAfter=network.target\n\n` +
    `[Service]\nType=oneshot\nWorkingDirectory=${link}\n` +
    // The same variables the app runs with. The dash keeps a missing file from failing the job.
    `EnvironmentFile=-${envFile}\nEnvironment=NODE_ENV=production\n` +
    path +
    `ExecStartPre=-/usr/bin/systemd-cat --identifier=${runTag} /usr/bin/echo EGG_JOB_RUN_START:\${INVOCATION_ID}\n` +
    commands.map((command) => `ExecStart=/bin/bash -lc ${JSON.stringify(systemdEscape(command))}\n`).join("") +
    `TimeoutStartSec=${JOB_TIMEOUT_SECONDS}\n` +
    `ExecStopPost=-/usr/bin/systemd-cat --identifier=${runTag} /usr/bin/echo EGG_JOB_RUN_END:\${INVOCATION_ID}:\${SERVICE_RESULT}:\${EXIT_CODE}:\${EXIT_STATUS}\n` +
    // A job gives way to the app: lower priority, and first in line for the out-of-memory killer.
    `Nice=10\nOOMScoreAdjust=500\n`
  );
}

export function jobTimerFile(args: { slug: string; jobId: string; name: string; schedule: Schedule; timeZone?: string; scope?: string }) {
  const { service } = jobUnits(args.slug, args.jobId, args.scope);
  const marker = `${UNIT_MARKER} project=${args.slug} job=${args.jobId}${args.scope ? ` scope=${args.scope}` : ""}\n`;
  return (
    marker +
    `[Unit]\nDescription=Egg schedule: ${args.name} (${args.slug})\n\n` +
    // Persistent=false: after downtime the job waits for its next time instead of running a backlog.
    `[Timer]\nOnCalendar=${toOnCalendar(args.schedule, args.timeZone)}\nPersistent=false\nAccuracySec=10s\nUnit=${service}\n\n` +
    `[Install]\nWantedBy=timers.target\n`
  );
}

/**
 * Write both unit files and start the timer (or leave it stopped for a paused
 * job). Exit 31 when the project has no release, 30 when a unit by that name
 * exists and is not ours. Running it again for the same job replaces its files.
 */
export function installJob(args: {
  home: string;
  slug: string;
  jobId: string;
  unitDir: string;
  serviceFile: string;
  timerFile: string;
  /** Validated calendar expression used by systemd-analyze before replacing an installed unit. */
  calendar?: string;
  /** Defaults to UTC for callers created before named time zones were added. */
  timeZone?: string;
  enabled: boolean;
  scope?: string;
}) {
  const { service, timer } = jobUnits(args.slug, args.jobId, args.scope);
  const scopeArg = args.scope === undefined ? "" : ` ${shellQuote(args.scope)}`;
  const timeZone = args.timeZone ?? "UTC";
  const zoneCheck = timeZone === "UTC"
    ? ""
    : args.calendar === undefined
      ? `echo ${shellQuote(`This container's systemd could not verify the requested IANA time zone (${timeZone}) because the calendar expression was missing.`)} >&2; exit ${TIME_ZONE_UNSUPPORTED_EXIT};\n`
      : `if ! command -v systemd-analyze >/dev/null 2>&1 || ! systemd-analyze calendar ${shellQuote(args.calendar)} >/dev/null 2>&1; then echo ${shellQuote(`This container's systemd or time-zone database cannot validate the requested IANA time zone (${timeZone}).`)} >&2; exit ${TIME_ZONE_UNSUPPORTED_EXIT}; fi\n`;
  const guard = (unit: string) => {
    const f = shellQuote(`${args.unitDir}/${unit}`);
    return (
      `if { [ -e ${f} ] || [ -L ${f} ]; } && ! egg_unit_ours ${f} ${shellQuote(args.slug)}${scopeArg}; then if egg_unit_marked ${f}; then echo ${shellQuote(`${unit} was created by Egg for another project, so it was left alone.`)} >&2; else echo ${shellQuote(`${unit} already exists and was not created by Egg, so it was left alone.`)} >&2; fi; exit ${NOT_OURS_EXIT}; fi\n` +
      `if { [ -e ${f} ] || [ -L ${f} ]; } && ! egg_job_unit_free ${f} ${shellQuote(args.slug)} ${shellQuote(args.jobId)}${scopeArg}; then echo ${shellQuote(`${unit} was created for another job, so it was left alone.`)} >&2; exit ${NOT_OURS_EXIT}; fi\n`
    );
  };
  const link = shellQuote(currentLink(args.home, args.slug));
  return (
    HEAD +
    SH_MARKER_HELPERS +
    JOB_OWNERSHIP_HELPER +
    SH_ENV_HELPERS +
    `[ -d ${link} ] || { echo "Deploy the project once before adding a job: there is nothing to run it in yet." >&2; exit ${NO_RELEASE_EXIT}; }\n` +
    zoneCheck +
    // A project deployed before the variables files moved is brought to the new layout first, so the job sees them.
    migrateEnvCall(args.home, args.slug, args.unitDir) +
    guard(service) +
    guard(timer) +
    `printf '%s' ${shellQuote(args.serviceFile)} > ${shellQuote(`${args.unitDir}/${service}`)}\n` +
    `printf '%s' ${shellQuote(args.timerFile)} > ${shellQuote(`${args.unitDir}/${timer}`)}\n` +
    `systemctl daemon-reload\n` +
    (args.enabled
      ? `systemctl enable ${shellQuote(timer)} --now >/dev/null 2>&1\n`
      : `systemctl disable ${shellQuote(timer)} --now >/dev/null 2>&1 || true\n`) +
    `echo "Installed ${timer}"\n`
  );
}

/** Stop and delete both units, but only ones this job owns exactly. */
export function removeJob(args: { slug: string; jobId: string; unitDir: string; scope?: string }) {
  const { service, timer } = jobUnits(args.slug, args.jobId, args.scope);
  const scopeArg = args.scope === undefined ? "" : ` ${shellQuote(args.scope)}`;
  const guard = (unit: string) => {
    const f = shellQuote(`${args.unitDir}/${unit}`);
    return (
      `if { [ -e ${f} ] || [ -L ${f} ]; } && ! egg_unit_is_job ${f} ${shellQuote(args.slug)} ${shellQuote(args.jobId)}${scopeArg}; then ` +
      `echo ${shellQuote(`${unit} was created for another job (or before jobs carried their id), so it was left alone.`)} >&2; exit ${NOT_OURS_EXIT}; fi\n`
    );
  };
  return (
    SH_MARKER_HELPERS +
    JOB_OWNERSHIP_HELPER +
    guard(timer) +
    guard(service) +
    // The timer first, so nothing starts the service again while it is being removed.
    removeOwnUnit(args.unitDir, timer, args.slug, args.scope) +
    removeOwnUnit(args.unitDir, service, args.slug, args.scope) +
    `true\n`
  );
}

/** Stop and delete these units, but only ones that carry our marker. Pass timers before their services. */
export function removeUnits(unitDir: string, units: string[], project?: string, scope?: string) {
  return SH_MARKER_HELPERS + units.map((u) => removeOwnUnit(unitDir, u, project, scope)).join("") + `true
`;
}

/** Start the job once now, without waiting for it to finish. */
export function runJobNow(args: { slug: string; jobId: string; unitDir: string; scope?: string }) {
  const { service } = jobUnits(args.slug, args.jobId, args.scope);
  const f = shellQuote(`${args.unitDir}/${service}`);
  return (
    HEAD +
    SH_MARKER_HELPERS +
    JOB_OWNERSHIP_HELPER +
    // The exact job id decides ownership here too: a colliding 8-hex name must
    // not let one job start another job's service.
    `if ! egg_unit_is_job ${f} ${shellQuote(args.slug)} ${shellQuote(args.jobId)}${args.scope === undefined ? "" : ` ${shellQuote(args.scope)}`}; then echo "That job is not installed on the container." >&2; exit ${NOT_INSTALLED_EXIT}; fi\n` +
    `state=$(systemctl show ${shellQuote(service)} -p ActiveState -p InvocationID -p Result -p ExecMainStatus 2>/dev/null || true)\n` +
    `active=$(printf '%s\\n' "$state" | sed -n 's/^ActiveState=//p' | head -n 1)\n` +
    `run_id=$(printf '%s\\n' "$state" | sed -n 's/^InvocationID=//p' | head -n 1)\n` +
    `before_id=$run_id\n` +
    `result=$(printf '%s\\n' "$state" | sed -n 's/^Result=//p' | head -n 1)\n` +
    `exit_status=$(printf '%s\\n' "$state" | sed -n 's/^ExecMainStatus=//p' | head -n 1)\n` +
    `if [ "$active" = active ] || [ "$active" = activating ]; then if printf '%s' "$run_id" | grep -qE '^[0-9a-f]{32}$'; then echo "RUN_ACTIVE|$run_id|$active|$result|$exit_status"; else echo "RUN_ACTIVE|||$result|$exit_status"; fi; exit 0; fi\n` +
    `systemctl start ${shellQuote(service)} --no-block\n` +
    `echo "Started ${service}"\n` +
    `for attempt in 1 2 3 4 5 6 7 8 9 10; do\n` +
    `  state=$(systemctl show ${shellQuote(service)} -p ActiveState -p InvocationID -p Result -p ExecMainStatus 2>/dev/null || true)\n` +
    `  active=$(printf '%s\\n' "$state" | sed -n 's/^ActiveState=//p' | head -n 1)\n` +
    `  run_id=$(printf '%s\\n' "$state" | sed -n 's/^InvocationID=//p' | head -n 1)\n` +
    `  result=$(printf '%s\\n' "$state" | sed -n 's/^Result=//p' | head -n 1)\n` +
    `  exit_status=$(printf '%s\\n' "$state" | sed -n 's/^ExecMainStatus=//p' | head -n 1)\n` +
    `  if printf '%s' "$run_id" | grep -qE '^[0-9a-f]{32}$' && [ "$run_id" != "$before_id" ]; then echo "RUN_STARTED|$run_id|$active|$result|$exit_status"; exit 0; fi\n` +
    `  sleep 0.1\n` +
    `done\n` +
    // Older systemd versions do not expose InvocationID. Keep the existing
    // run behavior, but return no fabricated identity in that case.
    `echo "RUN_ID_UNAVAILABLE"\n`
  );
}

/** Read the most recent bounded set of invocation markers and the current unit identity. */
export function jobRunEvents(args: { slug: string; jobId: string; unitDir: string; scope?: string; maxEvents: number }) {
  const { service } = jobUnits(args.slug, args.jobId, args.scope);
  const tag = shellQuote(`egg-job-run-${args.jobId}`);
  const serviceFile = shellQuote(`${args.unitDir}/${service}`);
  const loggerMarker = shellQuote(`/usr/bin/systemd-cat --identifier=egg-job-run-${args.jobId}`);
  const boundedEvents = Math.max(2, Math.min(Math.floor(args.maxEvents), 220));
  return (
    `version=$(systemctl --version 2>/dev/null | sed -nE '1s/^systemd ([0-9]+).*/\\1/p' | head -n 1 || true)\n` +
    `if printf '%s' "$version" | grep -qE '^[0-9]+$' && [ "$version" -ge 232 ]; then echo 'CAPABILITY|true'; else echo 'CAPABILITY|false'; fi\n` +
    `if [ -r ${serviceFile} ] && grep -Fq ${loggerMarker} ${serviceFile}; then echo 'MARKERS|true'; else echo 'MARKERS|false'; fi\n` +
    `show=$(systemctl show ${shellQuote(service)} -p ActiveState -p InvocationID -p Result -p ExecMainStatus 2>/dev/null || true)\n` +
    `active=$(printf '%s\\n' "$show" | sed -n 's/^ActiveState=//p' | head -n 1)\n` +
    `run_id=$(printf '%s\\n' "$show" | sed -n 's/^InvocationID=//p' | head -n 1)\n` +
    `result=$(printf '%s\\n' "$show" | sed -n 's/^Result=//p' | head -n 1)\n` +
    `exit_status=$(printf '%s\\n' "$show" | sed -n 's/^ExecMainStatus=//p' | head -n 1)\n` +
    `if printf '%s' "$run_id" | grep -qE '^[0-9a-f]{32}$'; then printf 'CURRENT|%s|%s|%s|%s\\n' "$active" "$run_id" "$result" "$exit_status"; fi\n` +
    `journalctl --no-pager --identifier=${tag} --lines=${boundedEvents} --output=short-unix 2>/dev/null | cut -c1-512 | head -c 110000 || true\n` +
    `true\n`
  );
}

/** Logs for exactly one systemd invocation. Both the line and byte bounds are deliberate. */
export function jobRunLogs(args: { slug: string; jobId: string; runId: string; lines: number; scope?: string }) {
  if (!JOB_RUN_ID.test(args.runId)) throw new Error("Not a job run id.");
  const { service } = jobUnits(args.slug, args.jobId, args.scope);
  const lineCount = Math.max(1, Math.min(Math.floor(args.lines), 120));
  return (
    `version=$(journalctl --version 2>/dev/null | sed -nE '1s/^systemd ([0-9]+).*/\\1/p' | head -n 1 || true)\n` +
    `if ! printf '%s' "$version" | grep -qE '^[0-9]+$' || [ "$version" -lt 233 ]; then echo JOB_RUN_LOGS_UNAVAILABLE; exit 0; fi\n` +
    `journalctl --no-pager --unit=${shellQuote(service)} _SYSTEMD_INVOCATION_ID=${shellQuote(args.runId)} --lines=${lineCount} --output=cat 2>/dev/null | grep -vE '^EGG_JOB_RUN_(START|END):' | cut -c1-2048 | head -c 245760 || true\n` +
    `true\n`
  );
}

/** Stop only the currently active invocation after checking systemd's real invocation id. */
export function cancelJobRun(args: { slug: string; jobId: string; runId: string; scope?: string }) {
  if (!JOB_RUN_ID.test(args.runId)) throw new Error("Not a job run id.");
  const { service } = jobUnits(args.slug, args.jobId, args.scope);
  const s = shellQuote(service);
  const tag = shellQuote(`egg-job-run-${args.jobId}`);
  return (
    `show=$(systemctl show ${s} -p ActiveState -p InvocationID 2>/dev/null || true)\n` +
    `active=$(printf '%s\\n' "$show" | sed -n 's/^ActiveState=//p' | head -n 1)\n` +
    `run_id=$(printf '%s\\n' "$show" | sed -n 's/^InvocationID=//p' | head -n 1)\n` +
    `if [ "$active" != active ] && [ "$active" != activating ]; then echo RUN_FINISHED; exit ${JOB_RUN_FINISHED_EXIT}; fi\n` +
    `if [ "$run_id" != ${shellQuote(args.runId)} ]; then echo RUN_CHANGED; exit ${JOB_RUN_CHANGED_EXIT}; fi\n` +
    // The timer is intentionally untouched. systemctl stop is unit-scoped, so
    // validate the InvocationID before the request and again after it; a changed
    // ID is reported instead of being treated as a successful cancellation.
    `systemctl stop ${s} --no-block\n` +
    `for attempt in 1 2 3 4 5 6 7 8 9 10; do\n` +
    `  show=$(systemctl show ${s} -p ActiveState -p InvocationID -p Result -p ExecMainStatus 2>/dev/null || true)\n` +
    `  active=$(printf '%s\\n' "$show" | sed -n 's/^ActiveState=//p' | head -n 1)\n` +
    `  run_id=$(printf '%s\\n' "$show" | sed -n 's/^InvocationID=//p' | head -n 1)\n` +
    `  result=$(printf '%s\\n' "$show" | sed -n 's/^Result=//p' | head -n 1)\n` +
    `  if [ "$run_id" != ${shellQuote(args.runId)} ] && { [ "$active" = active ] || [ "$active" = activating ]; }; then echo RUN_CHANGED; exit ${JOB_RUN_CHANGED_EXIT}; fi\n` +
    `  if [ "$active" != active ] && [ "$active" != activating ]; then break; fi\n` +
    `  sleep 0.1\n` +
    `done\n` +
    `if [ "$run_id" != ${shellQuote(args.runId)} ]; then echo RUN_CHANGED; exit ${JOB_RUN_CHANGED_EXIT}; fi\n` +
    `if [ "$active" = active ] || [ "$active" = activating ]; then echo RUN_STOP_PENDING; exit 0; fi\n` +
    `end=$(journalctl --no-pager --identifier=${tag} --lines=12 --output=cat 2>/dev/null | cut -c1-256 | grep -F ${shellQuote(`EGG_JOB_RUN_END:${args.runId}:`)} | tail -n 1 || true)\n` +
    `case "$end" in *":TERM"|*":KILL"|*":INT"|*":HUP") echo RUN_CANCELLED ;; *) echo "RUN_STOP_PENDING|$result" ;; esac\n` +
    `true\n`
  );
}

/**
 * Print how each job is doing as J<n>_<Key>=value lines, where n is the
 * position in `jobs`. Reads only. The last run's end time comes out as epoch
 * seconds (J<n>_LastEnd) so the app does not have to parse systemd's date text.
 */
export function jobStatus(args: { slug: string; jobIds: string[]; scope?: string }) {
  return (
    args.jobIds
      .map((jobId, n) => {
        const { service, timer } = jobUnits(args.slug, jobId, args.scope);
        const s = shellQuote(service);
        const t = shellQuote(timer);
        return (
          `systemctl show ${s} -p LoadState -p ActiveState -p Result -p ExecMainStatus 2>/dev/null | sed 's/^/J${n}_/' || true\n` +
          `systemctl show ${t} -p ActiveState 2>/dev/null | sed 's/^/J${n}_Timer/' || true\n` +
          `end=$(systemctl show ${s} -p ExecMainExitTimestamp 2>/dev/null | grep '^ExecMainExitTimestamp=' | head -n 1 | cut -d= -f2- || true)\n` +
          `if [ -n "$end" ] && [ "$end" != "n/a" ]; then echo "J${n}_LastEnd=$(date -d "$end" +%s 2>/dev/null || true)"; fi\n`
        );
      })
      .join("") + `true\n`
  );
}

/** The job's recent output from the journal. */
export function jobLogs(args: { slug: string; jobId: string; runId: string; lines: number; scope?: string }) {
  return jobRunLogs(args);
}
