/**
 * Request bodies for the operator screens: lifecycle controls, repository reconcile and
 * build recovery. Each builder mirrors the strict zod schema of the route it is posted to,
 * so a body that passes here is accepted there. Every builder returns a message instead of
 * throwing, so the form can show it next to the field that is wrong.
 *
 * Contracts (keep in step with the routes):
 *   lifecycle  POST /api/deployments/[id]/lifecycle  src/app/api/deployments/[id]/lifecycle/route.ts
 *   reconcile  POST /api/projects/[id]/reconcile     src/app/api/projects/[id]/reconcile/route.ts
 *   recovery   POST /api/admin/recovery/[serverId]   src/app/api/admin/recovery/[serverId]/route.ts
 *              (schema in src/server/operator-recovery.ts)
 */

export const MEMORY_MB_RANGE = { min: 128, max: 32768 } as const;
export const CPU_PERCENT_RANGE = { min: 1, max: 6400 } as const;

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export type LifecycleBody =
  | { action: "start" | "stop" | "restart" }
  | { action: "scale"; memoryMb?: number; cpuPercent?: number };

export type RecoveryBody = {
  confirm: true;
  workerStoppedConfirmed: true;
  workerId: string;
  holder: string;
  lockAt: string;
};

export type DriftDeployBody = { confirm: true; expectedSha: string };

/** Accepts only plain whole numbers, so "1e3", "12.5" and "  " are refused rather than coerced. */
function wholeNumber(raw: string, label: string, range: { min: number; max: number }, unit: string): Parsed<number> {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return { ok: false, error: `${label} must be a whole number of ${unit}.` };
  const value = Number(text);
  if (value < range.min || value > range.max) {
    return { ok: false, error: `${label} must be from ${range.min} to ${range.max} ${unit}.` };
  }
  return { ok: true, value };
}

/** Start, stop and restart need no input. Scale takes at least one limit; blank means "leave as is". */
export function lifecycleBody(
  action: "start" | "stop" | "restart" | "scale",
  limits: { memoryMb?: string; cpuPercent?: string } = {},
): Parsed<LifecycleBody> {
  if (action !== "scale") return { ok: true, value: { action } };
  const body: { action: "scale"; memoryMb?: number; cpuPercent?: number } = { action: "scale" };
  if (limits.memoryMb !== undefined && limits.memoryMb.trim() !== "") {
    const memory = wholeNumber(limits.memoryMb, "Memory", MEMORY_MB_RANGE, "MB");
    if (!memory.ok) return memory;
    body.memoryMb = memory.value;
  }
  if (limits.cpuPercent !== undefined && limits.cpuPercent.trim() !== "") {
    const cpu = wholeNumber(limits.cpuPercent, "CPU", CPU_PERCENT_RANGE, "percent");
    if (!cpu.ok) return cpu;
    body.cpuPercent = cpu.value;
  }
  if (body.memoryMb === undefined && body.cpuPercent === undefined) {
    return { ok: false, error: "Set a memory or CPU limit to scale this deployment." };
  }
  return { ok: true, value: body };
}

const BARE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Build the recovery body from one lock the inspection returned. The operator must tick
 * the box that says the original worker is stopped; heartbeat age alone is not proof.
 * lockAt must be the exact timestamp the lock carries, because the server compares it.
 */
export function recoveryBody(input: {
  workerId: string | null;
  holder: string | null;
  lockAt: string | null;
  workerStoppedConfirmed: boolean;
}): Parsed<RecoveryBody> {
  if (!input.workerStoppedConfirmed) {
    return { ok: false, error: "Tick the box to confirm the original build worker is stopped first." };
  }
  if (!input.workerId) return { ok: false, error: "This lock has no worker to recover. Inspect the server by hand." };
  if (!input.holder || !BARE_UUID.test(input.holder)) return { ok: false, error: "The build holder is not a deployment id." };
  if (!input.lockAt || !Number.isFinite(Date.parse(input.lockAt))) return { ok: false, error: "The lock has no valid timestamp." };
  return {
    ok: true,
    value: {
      confirm: true,
      workerStoppedConfirmed: true,
      workerId: input.workerId,
      holder: input.holder,
      lockAt: input.lockAt,
    },
  };
}

/** Deploy exactly the commit the drift check reported. The server refuses if the branch moved. */
export function driftDeployBody(expectedSha: string | null): Parsed<DriftDeployBody> {
  if (!expectedSha || !/^[0-9a-f]{40}$/i.test(expectedSha)) {
    return { ok: false, error: "Check the branch again before deploying: no commit was found." };
  }
  return { ok: true, value: { confirm: true, expectedSha } };
}
