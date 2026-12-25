import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockSsh, wslEnabled, type MockSsh } from "@/server/test/mock-ssh";
import { OWNER_FILE, sweepOrphanedMocks } from "@/server/test/orphans";

const DISTRO = process.env.TEST_WSL_DISTRO ?? "Ubuntu";

const inWsl = (script: string, arg = "") =>
  spawnSync("wsl.exe", ["-d", DISTRO, "-e", "bash", "-c", script, "_", arg], { encoding: "utf8" }).stdout.trim();

/** Start a long sleeper working inside a mock home, as a fake service would. */
const startService = (home: string) =>
  inWsl('cd "$1" || exit 1; setsid nohup sleep 120 >/dev/null 2>&1 </dev/null & echo $!; sleep 0.5', home);
const running = (pid: string) => inWsl('kill -0 "$1" 2>/dev/null && echo yes || echo no', pid) === "yes";

// Every step here is its own wsl.exe start, which takes seconds on a busy machine.
describe.skipIf(!wslEnabled())("clearing what a killed test run left behind", { timeout: 90_000 }, () => {
  let abandoned: MockSsh;
  let inUse: MockSsh;

  beforeAll(async () => {
    abandoned = await startMockSsh({ authorizedKeys: [] });
    inUse = await startMockSsh({ authorizedKeys: [] });
  });

  afterAll(async () => {
    inWsl('for p in /proc/[0-9]*; do [ "$(readlink "$p/cwd" 2>/dev/null)" = "$1" ] && kill "${p#/proc/}"; done; true', inUse.home);
    await Promise.all([abandoned.stop(), inUse.stop()]);
  });

  it("stops the services of a mock whose test process is gone, and leaves a live one alone", () => {
    expect(inWsl(`cat "$1/${OWNER_FILE}"`, inUse.home)).toBe(String(process.pid));
    const left = startService(abandoned.home);
    const kept = startService(inUse.home);
    expect(running(left)).toBe(true);
    // The record of a process that has already exited, as a killed run leaves it.
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    abandoned.writeFile(`${abandoned.home}/${OWNER_FILE}`, `${gone}\n`);

    sweepOrphanedMocks(DISTRO);

    expect(running(left)).toBe(false);
    expect(running(kept)).toBe(true);
    expect(inWsl('test -d "$1" && echo there || echo gone', abandoned.home)).toBe("gone");
    expect(inWsl('test -d "$1" && echo there || echo gone', inUse.home)).toBe("there");
  });
});
