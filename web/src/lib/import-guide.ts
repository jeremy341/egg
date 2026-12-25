/** Pure rules of the guided import screen (components/import-app.tsx). No React and no server code. */

export type SwitchOutcome =
  | { kind: "done" }
  /** Refused before anything happened, or put back. `message` says why. */
  | { kind: "original-running"; message: string }
  /** The browser lost the answer; the server may still be working. */
  | { kind: "waiting" }
  /** The server gave up and could not prove what is running now. */
  | { kind: "unknown" };

/**
 * What a failed confirm request really means, from the plan's saved state. A switch can outlive the
 * request that started it (a proxy timeout, a closed laptop), so the request's own error is not enough.
 * `serverAnswered` is true when the error came from Egg itself, which only answers once it has finished.
 */
export function switchOutcome(plan: { state: string }, serverAnswered: boolean, message: string): SwitchOutcome {
  if (plan.state === "completed") return { kind: "done" };
  if (plan.state === "failed") return { kind: "original-running", message };
  if (!serverAnswered) return { kind: "waiting" };
  // Still "planned" after an answer: the server refused before it started.
  return plan.state === "planned" ? { kind: "original-running", message } : { kind: "unknown" };
}

/** The branch name the screen suggests for the test copy. Never the production branch, which would not be a preview. */
export function suggestedBranch(productionBranch: string): string {
  return productionBranch === "egg-import" ? "egg-import-2" : "egg-import";
}

/** One word for a POSIX shell. */
function quote(word: string): string {
  return /^[A-Za-z0-9._:/-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

/** Puts the running commit on a branch of its own, so Egg can build exactly that commit. `folder` is relative to home. */
export function pushCommand(folder: string | null, branch: string): string {
  const push = `git push origin ${quote(`HEAD:refs/heads/${branch}`)}`;
  return folder ? `cd ~/${quote(folder)} && ${push}` : push;
}

/** The names planImport accepts: a systemd service that is not one of Egg's own. */
export function serviceNameProblem(name: string): string | null {
  const value = name.trim();
  if (!value) return "Enter the name of the service.";
  if (value.startsWith("egg-")) return "Names that start with egg- belong to Egg and cannot be imported.";
  if (!/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}\.service$/.test(value)) {
    return "Use the full service name, ending in .service, such as my-app.service.";
  }
  return null;
}

/**
 * Whether a new project may be saved without a deploy because the only thing in its way is the running
 * app it is meant to take over. A clash over the project's own service or folder name is never that.
 */
export function onlyRunningAppInTheWay(blocking: { kind: string; name: string }[]): boolean {
  return (
    blocking.length > 0 &&
    blocking.every(
      (item) => item.kind === "port" || item.kind === "process" || (item.kind === "unit" && !item.name.startsWith("egg-"))
    )
  );
}
