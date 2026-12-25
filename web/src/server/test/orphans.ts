import { spawnSync } from "node:child_process";

/**
 * A test run that is killed (a tool timeout, a closed terminal) never runs its afterAll hooks, so
 * the services its mock containers started in WSL keep running, holding memory and ports. Each mock
 * container records the test process that made it, and the next run clears the ones whose process
 * is gone. Homes without that record, and homes of runs that are still alive, are left alone.
 */
export const OWNER_FILE = ".egg-test-owner";

const MOCK_HOME = /^\/tmp\/egg-home-[0-9a-f]+$/;

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function inWsl(distro: string, script: string, args: string[] = []): string {
  const run = spawnSync("wsl.exe", ["-d", distro, "-e", "bash", "-c", script, "_", ...args], { encoding: "utf8", timeout: 60_000 });
  return run.stdout ?? "";
}

/** Stops what runs inside abandoned mock homes and removes them. Returns the homes it cleared. */
export function sweepOrphanedMocks(distro: string): string[] {
  const listed = inWsl(distro, `for f in /tmp/egg-home-*/${OWNER_FILE}; do [ -f "$f" ] && echo "\${f%/*} $(cat "$f")"; done; true`);
  const dead = listed
    .split("\n")
    .map((line) => line.trim().split(" "))
    .filter(([home, pid]) => MOCK_HOME.test(home) && Number(pid) > 0 && !processAlive(Number(pid)))
    .map(([home]) => home);
  if (dead.length === 0) return [];
  // A process belongs to a home when it works inside it, so nothing outside can be hit.
  inWsl(
    distro,
    'for home in "$@"; do for p in /proc/[0-9]*; do case "$(readlink "$p/cwd" 2>/dev/null)/" in "$home"/*) kill "${p#/proc/}" 2>/dev/null;; esac; done; rm -rf "$home"; done; true',
    dead,
  );
  return dead;
}
