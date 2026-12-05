import { RELEASE_ID, serverDiscriminator, unitName } from "@/server/deploy/layout";
import { serviceStatus } from "@/server/deploy/remote";
import { captureCrashEventSafe, crashKindFromResult, detectCrashFromJournal, journalTimestamp } from "@/server/crash-events";
import { HttpError } from "@/server/http";
import { getReadableProject, type ProjectRow } from "@/server/projects";
import { getServerForUser, withServerSession } from "@/server/servers";
import { SshError } from "@/server/ssh/connection";

export type ServiceState = "running" | "starting" | "failed" | "stopped" | "not_deployed" | "unknown";

export type ServiceStatus = {
  state: ServiceState;
  /** systemd's own word for it, for example "running" or "auto-restart". */
  detail: string | null;
  pid: number | null;
  uptimeSeconds: number | null;
  /** Memory the service uses, in MB. */
  memoryMb: number | null;
  /** Total CPU time the service has used so far, in nanoseconds. */
  cpuNs: number | null;
  /** How many times systemd has restarted it since it was last started by hand. */
  restarts: number | null;
  /** systemd's result for the last exit or run, such as "success" or "oom-kill". Null when unknown. */
  result: string | null;
  /** systemd's identifier for the current unit invocation, used to deduplicate crash captures. */
  invocationId: string | null;
  /** Verified release UUID linked to current before and after the probe. */
  releaseId: string | null;
  /** Exit status of the main process, when it exited with one. */
  exitCode: number | null;
  /** Signal number that killed the main process, when it was killed. */
  exitSignal: number | null;
  /** Bounded journal output captured while the unit was failed. */
  crashOutput: string[] | null;
  /** One request to the health path. Code 0 means nothing answered. */
  http: { code: number; ms: number | null } | null;
  /**
   * How the last main process ended, when it was not a clean exit: its exit
   * status and systemd's reason (exit-code, signal, oom-kill, ...). Null when
   * the last exit was clean or systemd has none.
   */
  lastExit?: { code: number | null; reason: string } | null;
  checkedAt: string;
};

/** systemd prints the largest 64-bit number when it has no figure. */
const UNSET = "18446744073709551615";

function num(value: string | undefined): number | null {
  if (!value || !/^\d+(\.\d+)?$/.test(value)) return null;
  return Number(value);
}

/** Turn the script's EGG_KEY=value lines into a status. Pure, so it is easy to test. */
export function parseServiceStatus(stdout: string, at = new Date()): ServiceStatus {
  const kv = new Map<string, string>();
  // Everything after EGG_CRASH_BEGIN is journal text from the app's own output.
  // Once it starts, EGG_ keys are never trusted again: a container can print
  // "EGG_ACTIVE=active" all it likes, it stays snapshot content.
  const crashOutput: string[] = [];
  let crashed = false;
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (crashed) {
      if (trimmed !== "EGG_CRASH_END") crashOutput.push(line);
      continue;
    }
    if (trimmed === "EGG_CRASH_BEGIN") {
      crashed = true;
      continue;
    }
    const m = /^EGG_([A-Za-z]+)=(.*)$/.exec(line.trim());
    if (m) kv.set(m[1], m[2].trim());
  }

  const active = kv.get("ActiveState") || kv.get("ACTIVE") || "";
  const detail = kv.get("SubState") || null;
  let state: ServiceState = "unknown";
  if (kv.get("LoadState") === "not-found") state = "not_deployed";
  else if (active === "active") state = "running";
  else if (active === "activating" || active === "reloading") state = "starting";
  else if (active === "failed") state = "failed";
  else if (active === "inactive" || active === "deactivating") state = "stopped";

  let memoryMb: number | null = null;
  const mem = kv.get("MemoryCurrent");
  if (mem && /^\d+$/.test(mem) && mem !== UNSET) {
    memoryMb = Math.round((Number(mem) / 1048576) * 10) / 10;
  }

  let uptimeSeconds: number | null = null;
  const mono = num(kv.get("ActiveEnterTimestampMonotonic"));
  const machine = num(kv.get("UPTIME"));
  if (state === "running" && mono && machine !== null) {
    uptimeSeconds = Math.max(0, Math.round(machine - mono / 1e6));
  }

  let http: ServiceStatus["http"] = null;
  const h = /^(\d{3})\s+([\d.]+)$/.exec(kv.get("HTTP") ?? "");
  if (h) {
    const code = Number(h[1]);
    http = { code, ms: code === 0 ? null : Math.round(Number(h[2]) * 1000) };
  }

  const pid = num(kv.get("MainPID"));
  const releaseId = kv.get("RELEASE");
  const exitReason = kv.get("Result") ?? kv.get("RESULT") ?? "";
  const execStatus = kv.get("ExecMainStatus");
  const exitStatus = execStatus && /^\d+$/.test(execStatus) && execStatus !== UNSET ? Number(execStatus) : null;
  const execCode = kv.get("ExecMainCode");
  const lastExit = exitReason && exitReason !== "success" ? { code: exitStatus, reason: exitReason } : null;
  return {
    lastExit,
    state,
    detail,
    pid: pid && pid > 0 ? pid : null,
    uptimeSeconds,
    memoryMb,
    cpuNs: (() => {
      const v = kv.get("CPUUsageNSec");
      return v && /^[0-9]+$/.test(v) && v !== UNSET ? Number(v) : null;
    })(),
    restarts: num(kv.get("NRestarts")),
    invocationId: kv.get("InvocationID") || null,
    releaseId: releaseId && RELEASE_ID.test(releaseId) ? releaseId : null,
    result: exitReason || null,
    exitCode: execCode === "exited" ? exitStatus : null,
    exitSignal: execCode === "killed" ? exitStatus : null,
    crashOutput: crashed ? crashOutput : null,
    http,
    checkedAt: at.toISOString(),
  };
}

/** Ask the container how the project's production service is doing right now. */
export async function fetchServiceStatus(userId: string, projectId: string): Promise<ServiceStatus> {
  const project = await getReadableProject(userId, projectId);
  const server = await getServerForUser(project.userId, project.serverId);
  let res;
  try {
    res = await withServerSession(server, (s) =>
      s.script(
        serviceStatus({ unit: unitName(project.slug, undefined, serverDiscriminator(server.id)), port: project.workloadKind === "worker" ? null : project.port, path: project.healthPath }),
        { timeoutMs: 20_000 }
      )
    );
  } catch (err) {
    // Say what went wrong in words a person can act on, not as a 500.
    if (err instanceof SshError) {
      throw new HttpError(err.kind === "timeout" ? 504 : 502, err.message.replace(/\.$/, ""), "upstream");
    }
    throw err;
  }
  if (res.code !== 0) {
    throw new HttpError(502, "Could not read the service from your container.", "upstream");
  }
  const status = parseServiceStatus(res.stdout);
  await captureCrashFromStatus(project, status);
  return status;
}

/**
 * Keep a durable crash snapshot when the probe caught the unit failed. The kind
 * comes from systemd's own Result when it gave one, from the journal markers
 * otherwise; the occurrence time comes from the journal timestamps, so a probe
 * that keeps seeing the same failed unit never counts the same crash twice.
 * Diagnostics: the capture cannot throw and must not slow or break the status.
 */
export async function captureCrashFromStatus(project: ProjectRow, status: ServiceStatus) {
  const kind = crashKindFromResult(status.result, status.exitCode, status.exitSignal);
  if (!kind) return;
  const lines = status.crashOutput ?? [];
  const detection = detectCrashFromJournal(lines);
  await captureCrashEventSafe({
    projectId: project.id,
    kind,
    result: status.result,
    exitCode: status.exitCode,
    exitSignal: status.exitSignal,
    outputLines: lines,
    restarts: status.restarts,
    releaseId: status.releaseId ?? null,
    at: detection ? journalTimestamp(lines[detection.lineIndex]) : null,
  });
}

// ------------------------------------------------------------ last known status

/**
 * How long a service reading is reused. The monitor writes its own samples
 * every few minutes, but they carry no health-path answer, so the page keeps
 * the last full reading for a short while instead of opening an SSH session on
 * every view. "Check now" bypasses it.
 */
export const STATUS_TTL_MS = 30_000;
const STATUS_CACHE_MAX = 500;

type Reading = { status: ServiceStatus; at: number };
const recentReadings = new Map<string, Reading>();
const readingsInFlight = new Map<string, Promise<ServiceStatus>>();

/** Pure: is a reading taken at `at` still fresh at `now`. */
export function isFresh(at: number, now: number, ttlMs = STATUS_TTL_MS): boolean {
  return now >= at && now - at < ttlMs;
}

/** Forget the stored reading for a project, for example after a restart. */
export function forgetServiceStatus(projectId: string) {
  recentReadings.delete(projectId);
}

/**
 * The last reading for a project if it is under `STATUS_TTL_MS` old, otherwise
 * a new one. Ownership is always checked first. `fresh` skips the stored
 * reading. The `status.checkedAt` field says when the container was asked.
 */
export async function lastKnownServiceStatus(
  userId: string,
  projectId: string,
  opts: { fresh?: boolean; now?: () => number } = {}
): Promise<{ status: ServiceStatus; cached: boolean }> {
  const now = opts.now ?? Date.now;
  const project = await getReadableProject(userId, projectId);
  const hit = recentReadings.get(project.id);
  if (!opts.fresh && hit && isFresh(hit.at, now())) return { status: hit.status, cached: true };

  // Two people (or two tabs) asking at once share one SSH session.
  let pending = readingsInFlight.get(project.id);
  if (!pending) {
    pending = fetchServiceStatus(userId, project.id).finally(() => readingsInFlight.delete(project.id));
    readingsInFlight.set(project.id, pending);
  }
  const status = await pending;
  recentReadings.delete(project.id);
  recentReadings.set(project.id, { status, at: now() });
  if (recentReadings.size > STATUS_CACHE_MAX) {
    const oldest = recentReadings.keys().next().value;
    if (oldest !== undefined) recentReadings.delete(oldest);
  }
  return { status, cached: false };
}
