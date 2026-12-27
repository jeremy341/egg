import { and, desc, eq, sql } from "drizzle-orm";
import { newId, sha256Hex } from "@/server/crypto";
import { getDb, schema, withLockRetry } from "@/server/db";
import { getReadableProject } from "@/server/projects";

/**
 * Durable crash snapshots with grouping. When a status probe or a journal read
 * finds a project's service failed, the last journal lines are bounded into a
 * snapshot and stored on one row per distinct crash shape: systemd's result
 * (oom-kill, exit code, signal, start limit), the restart counter and the live
 * release go with it, and a recurring crash increments `count` on its group
 * instead of adding rows. Diagnostics must never break deployment or status
 * flows, so every capture goes through `captureCrashEventSafe`, which cannot
 * throw, and the pure helpers here never touch the network.
 */

export type CrashKind = (typeof schema.CRASH_KINDS)[number];

/** The final journal lines kept in one snapshot: few lines, small bytes. */
export const CRASH_OUTPUT_MAX_LINES = 40;
export const CRASH_OUTPUT_MAX_BYTES = 8 * 1024;
export const CRASH_OUTPUT_MAX_LINE_CHARS = 2000;

// The lines systemd and the kernel write into a unit's journal when a service
// dies. `journalctl -u <unit>` only shows entries attributed to the unit, so
// the kernel's OOM lines appear here without a unit prefix.
const OOM_LINE = /out of memory: killed process|memory cgroup out of memory|oom-kill:constraint=|invoked oom-killer/i;
const FAILED_RESULT_LINE = /\.service: Failed with result '([^']+)'/i;
const MAIN_EXIT_LINE = /\.service: Main process exited, code=(exited|killed), status=(\d+)(?:\/[A-Z]+)?/i;
const START_LIMIT_LINE = /start request repeated too quickly/i;

export type CrashDetection = {
  kind: CrashKind;
  result: string | null;
  exitCode: number | null;
  exitSignal: number | null;
  /** Index of the journal line the detection came from. */
  lineIndex: number;
};

function kindFromSystemdResult(result: string): CrashKind {
  switch (result) {
    case "oom-kill":
      return "oom_kill";
    case "exit-code":
      return "exit_code";
    case "signal":
    case "core-dump":
      return "signal";
    case "start-limit-hit":
      return "start_limit";
    default:
      return "unknown";
  }
}

/**
 * The crash kind for systemd's own verdict on the failed activation
 * (`Result`, plus `ExecMainCode`/`ExecMainStatus`). Null when systemd said
 * nothing about a failure — a clean success is not a crash.
 */
export function crashKindFromResult(
  result: string | null,
  exitCode: number | null,
  exitSignal: number | null
): CrashKind | null {
  if (result && result !== "success") return kindFromSystemdResult(result);
  if (exitCode !== null && exitCode > 0) return "exit_code";
  if (exitSignal !== null && exitSignal > 0) return "signal";
  return null;
}

/**
 * The newest crash in a journal window (lines oldest first), read backwards so
 * the most recent failure wins. systemd's own `Failed with result` line decides
 * the kind; a killed main process falls back to `signal`, a failed one to
 * `exit_code`; kernel OOM lines say `oom_kill` outright. Null when the window
 * shows no crash.
 */
export function detectCrashFromJournal(lines: string[]): CrashDetection | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (OOM_LINE.test(line)) {
      return { kind: "oom_kill", result: "oom-kill", exitCode: null, exitSignal: null, lineIndex: i };
    }
    const failed = FAILED_RESULT_LINE.exec(line);
    if (failed) {
      const kind = kindFromSystemdResult(failed[1]);
      const neighbour = mainExitAround(lines, i);
      return {
        kind,
        result: failed[1],
        exitCode: neighbour?.exitCode ?? null,
        exitSignal: neighbour?.exitSignal ?? null,
        lineIndex: i,
      };
    }
    if (START_LIMIT_LINE.test(line)) {
      return { kind: "start_limit", result: "start-limit-hit", exitCode: null, exitSignal: null, lineIndex: i };
    }
    const exited = MAIN_EXIT_LINE.exec(line);
    if (exited) {
      const status = Number(exited[2]);
      if (exited[1].toLowerCase() === "killed") {
        return { kind: "signal", result: null, exitCode: null, exitSignal: status, lineIndex: i };
      }
      if (status > 0) {
        return { kind: "exit_code", result: null, exitCode: status, exitSignal: null, lineIndex: i };
      }
      // A clean exit (status=0) is not a crash; keep looking for the real failure.
    }
  }
  return null;
}

/** The `Main process exited` line next to a `Failed with result` line, when there is one. */
function mainExitAround(lines: string[], at: number): { exitCode: number | null; exitSignal: number | null } | null {
  for (let i = Math.max(0, at - 3); i <= Math.min(lines.length - 1, at + 3); i++) {
    const m = MAIN_EXIT_LINE.exec(lines[i]);
    if (m) {
      const status = Number(m[2]);
      return m[1].toLowerCase() === "killed" ? { exitCode: null, exitSignal: status } : { exitCode: status, exitSignal: null };
    }
  }
  return null;
}

/**
 * The journal timestamp of a line written with `-o short-iso`, which is what
 * both the status probe and the log reads use. Null when the line carries no
 * readable timestamp, so a caller can fall back to the probe time.
 */
const JOURNAL_TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|UTC|[+-]\d{2}:?\d{2})?/;

export function journalTimestamp(line: string | undefined): Date | null {
  if (!line) return null;
  const m = JOURNAL_TIMESTAMP.exec(line);
  if (!m) return null;
  let tail = m[2] ?? "";
  if (tail === "UTC") tail = "Z";
  if (/^[+-]\d{4}$/.test(tail)) tail = `${tail.slice(0, 3)}:${tail.slice(3)}`;
  const parsed = new Date(`${m[1]}${tail || "Z"}`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** Systemd's own narration in the unit journal, never the app's own output. */
// Lines from systemd itself ("Stopped x.service", "Failed to start x.service") name the unit with no colon.
const SYSTEMD_NARRATION = /(^|\s)([\w@.-]*\.service:|systemd\[\d+\]:)\s/;

/**
 * The line the group key is made from. For an OOM kill, the kernel's own line
 * (it names the process); otherwise the app's last output line before systemd
 * narrated the failure. Every candidate is normalized, so the key is stable
 * even when the same crash prints slightly different numbers each time.
 */
export function pickErrorLine(lines: string[], kind: CrashKind): string | null {
  const nonEmpty = (line: string) => line.trim().length > 0;
  if (kind === "oom_kill") {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (OOM_LINE.test(lines[i]) && nonEmpty(lines[i])) return lines[i];
    }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!nonEmpty(line)) continue;
    if (kind === "oom_kill" && OOM_LINE.test(line)) return line;
    if (!SYSTEMD_NARRATION.test(line) && !line.trimStart().startsWith("EGG_")) return line;
  }
  return lines.findLastIndex(nonEmpty) >= 0 ? lines.filter(nonEmpty).at(-1)! : null;
}

/**
 * Collapse a journal line into its stable shape: no timestamp, no ANSI escapes
 * or control bytes, lowercased, hex ids and number runs reduced to `#`, at most
 * 160 characters. The same crash keeps this shape across occurrences.
 */
export function normalizeErrorLine(line: string): string {
  const stripped = line
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/^\d{4}-\d{2}-\d{2}T[\d:.+]+(?:Z|UTC|[+-]\d{2}:?\d{2})?\s*/i, "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .toLowerCase()
    .replace(/[0-9a-f]{8,}/g, "#")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim();
  return stripped.slice(0, 160) || "unspecified";
}

/** The group key: a digest of the kind and the normalized line. */
export function crashGroupKey(kind: CrashKind, signature: string): string {
  return sha256Hex(`${kind}|${signature}`);
}

/**
 * Bound a journal window into a snapshot: the final lines, each stripped of
 * escapes and control bytes, capped per line, per line count and per byte
 * budget. `truncated` is true whenever anything was dropped.
 */
export function boundCrashOutput(
  lines: string[],
  maxLines = CRASH_OUTPUT_MAX_LINES,
  maxBytes = CRASH_OUTPUT_MAX_BYTES
): { text: string; truncated: boolean } {
  const kept: string[] = [];
  let bytes = 0;
  let truncated = false;
  for (let i = lines.length - 1; i >= 0 && kept.length < maxLines && bytes < maxBytes; i--) {
    let line = lines[i]
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
    const characters = Array.from(line);
    if (characters.length > CRASH_OUTPUT_MAX_LINE_CHARS) {
      line = characters.slice(0, CRASH_OUTPUT_MAX_LINE_CHARS).join("");
      truncated = true;
    }
    const allowance = maxBytes - bytes - 1;
    if (allowance < 0) {
      truncated = true;
      break;
    }
    let accepted = "";
    for (const character of line) {
      if (Buffer.byteLength(accepted + character, "utf8") > allowance) {
        truncated = true;
        break;
      }
      accepted += character;
    }
    if (accepted.length === 0) continue;
    kept.push(accepted);
    bytes += Buffer.byteLength(accepted, "utf8") + 1;
  }
  if (kept.length < lines.length) truncated = true;
  return { text: kept.reverse().join("\n"), truncated };
}

export type CrashOccurrence = {
  projectId: string;
  kind: CrashKind;
  /** systemd's Result for the failed activation, when the probe reported it. */
  result: string | null;
  exitCode: number | null;
  exitSignal: number | null;
  /** Raw journal lines around the crash, oldest first. */
  outputLines: string[];
  restarts: number | null;
  releaseId: string | null;
  /**
   * When the crash happened, taken from the journal timestamps so the two
   * capture paths agree. Null when only the probe caught the failure and the
   * journal said nothing distinct; such a capture still creates the group but
   * never inflates its count, so a unit sitting failed cannot be counted twice.
   */
  at: Date | null;
};

function uniqueViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/i.test(err.message);
}

/**
 * Store one crash occurrence under its group: first sight inserts the row,
 * a later journal-timestamped sighting of the same shape increments `count`
 * and refreshes the snapshot, and a sighting without a distinct timestamp
 * leaves the row as it is. Returns the row after the write.
 */
export async function recordCrashEvent(o: CrashOccurrence): Promise<schema.CrashEventRow> {
  return withLockRetry(async () => {
    const db = await getDb();
    const snapshot = boundCrashOutput(o.outputLines);
    const signature = normalizeErrorLine(pickErrorLine(o.outputLines, o.kind) ?? "");
    const groupKey = crashGroupKey(o.kind, signature);
    const where = and(eq(schema.crashEvents.projectId, o.projectId), eq(schema.crashEvents.groupKey, groupKey));

    const existing = await db.select().from(schema.crashEvents).where(where).get();
    if (!existing) {
      const now = new Date();
      try {
        await db.insert(schema.crashEvents).values({
          id: newId(),
          projectId: o.projectId,
          groupKey,
          kind: o.kind,
          result: o.result,
          exitCode: o.exitCode,
          exitSignal: o.exitSignal,
          signature,
          output: snapshot.text,
          outputTruncated: snapshot.truncated,
          restarts: o.restarts,
          releaseId: o.releaseId,
          count: 1,
          firstSeenAt: o.at ?? now,
          lastSeenAt: o.at ?? now,
          updatedAt: now,
        });
      } catch (err) {
        // Two probes catching the same first crash at once: the loser adopts the winner's row.
        if (!uniqueViolation(err)) throw err;
      }
    } else if (o.at && o.at.getTime() > existing.lastSeenAt.getTime()) {
      await db
        .update(schema.crashEvents)
        .set({
          count: sql`${schema.crashEvents.count} + 1`,
          kind: o.kind,
          result: o.result,
          exitCode: o.exitCode,
          exitSignal: o.exitSignal,
          signature,
          output: snapshot.text,
          outputTruncated: snapshot.truncated,
          restarts: o.restarts,
          releaseId: o.releaseId,
          lastSeenAt: o.at,
          updatedAt: new Date(),
        })
        .where(eq(schema.crashEvents.id, existing.id));
    }
    const after = await db.select().from(schema.crashEvents).where(where).get();
    if (!after) throw new Error("The crash event disappeared while it was being recorded.");
    return after;
  });
}

/** Diagnostics must never break the status or log flows: record, and report the failure as a warning. */
export async function captureCrashEventSafe(o: CrashOccurrence): Promise<void> {
  try {
    await recordCrashEvent(o);
  } catch (err) {
    console.warn("crash-event capture failed", err instanceof Error ? err.message : err);
  }
}

/**
 * Detect a crash in a window of journal lines (oldest first) and record it with
 * a snapshot of the output around the newest detection. Never throws. This is
 * the capture path for journal reads (`runtime-info.ts`); the probe path
 * (`service-status.ts`) records systemd's own fields on top of this.
 */
export async function captureCrashFromJournalLines(projectId: string, lines: string[]): Promise<void> {
  const detection = detectCrashFromJournal(lines);
  if (!detection) return;
  const start = Math.max(0, detection.lineIndex - (CRASH_OUTPUT_MAX_LINES + 8));
  const end = Math.min(lines.length, detection.lineIndex + 3);
  await captureCrashEventSafe({
    projectId,
    kind: detection.kind,
    result: detection.result,
    exitCode: detection.exitCode,
    exitSignal: detection.exitSignal,
    outputLines: lines.slice(start, end),
    restarts: null,
    releaseId: null,
    at: journalTimestamp(lines[detection.lineIndex]),
  });
}

// ------------------------------------------------------------------ API reads

/** A project's crash groups, most recently seen first. 404s for a foreign project. */
export async function listCrashEventGroups(userId: string, projectId: string, limit: number): Promise<schema.CrashEventRow[]> {
  const project = await getReadableProject(userId, projectId);
  const db = await getDb();
  return db
    .select()
    .from(schema.crashEvents)
    .where(eq(schema.crashEvents.projectId, project.id))
    .orderBy(desc(schema.crashEvents.lastSeenAt))
    .limit(Math.max(1, Math.min(Math.floor(limit), 100)))
    .all();
}

/** One crash group of a project, by row id. Null when it does not exist or is not this project's. */
export async function getCrashEventGroup(userId: string, projectId: string, groupId: string): Promise<schema.CrashEventRow | null> {
  const project = await getReadableProject(userId, projectId);
  const db = await getDb();
  const row = await db
    .select()
    .from(schema.crashEvents)
    .where(and(eq(schema.crashEvents.id, groupId), eq(schema.crashEvents.projectId, project.id)))
    .get();
  return row ?? null;
}
