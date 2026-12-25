/** Plain words for the backups page (components/admin-backups.tsx). Pure, so it can be tested without a browser. */

export type CheckStatus = "pass" | "fail" | "skip";

const NAMES: Record<string, { title: string; fail: string }> = {
  gunzip: { title: "The file can be unpacked", fail: "The file is damaged or incomplete." },
  "sqlite file": { title: "It is a database file", fail: "This is not a database file." },
  open: { title: "The database opens", fail: "The database could not be opened." },
  integrity_check: { title: "The data is not damaged", fail: "The database reports damage." },
  foreign_key_check: { title: "Records still belong together", fail: "Some records point to others that are missing." },
  migrations: { title: "This version of Egg can use it", fail: "This version of Egg cannot use it." },
  "row counts": { title: "All important tables are there", fail: "Important tables are missing." },
  "sealed value": { title: "Your APP_SECRET unlocks it", fail: "Your APP_SECRET does not unlock its secrets." },
};

/** One line of the restore check as a sentence for people. Unknown names fall back to the script's own word. */
export function checkTitle(line: { status: CheckStatus; name: string }): string {
  const known = NAMES[line.name];
  if (!known) return line.name;
  return line.status === "fail" ? known.fail : known.title;
}

export const CHECK_WORD: Record<CheckStatus, string> = { pass: "Passed", fail: "Failed", skip: "Not checked" };

export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

export type RunState = "running" | "failed" | "removed" | "saved";

/** An unfinished run older than this was cut off, for example by a restart. */
const STALE_RUN_MS = 60 * 60_000;

export function runState(
  run: { startedAt: string; finishedAt: string | null; ok: boolean; available: boolean },
  now: number
): RunState {
  if (run.finishedAt === null) return now - Date.parse(run.startedAt) > STALE_RUN_MS ? "failed" : "running";
  if (!run.ok) return "failed";
  return run.available ? "saved" : "removed";
}
