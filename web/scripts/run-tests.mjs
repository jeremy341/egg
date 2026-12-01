import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export async function runWithTestTemp(args, parent = tmpdir()) {
  const temp = await mkdtemp(join(parent, "egg-test-run-"));
  const child = spawn(process.execPath, args, {
    env: { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp },
    stdio: "inherit",
  });
  const forwardInterrupt = () => child.kill("SIGINT");
  const forwardTerminate = () => child.kill("SIGTERM");
  process.on("SIGINT", forwardInterrupt);
  process.on("SIGTERM", forwardTerminate);
  try {
    const [code, signal] = await once(child, "close");
    return code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1);
  } finally {
    process.off("SIGINT", forwardInterrupt);
    process.off("SIGTERM", forwardTerminate);
    // libSQL on Windows may keep test files open until the worker has exited.
    try {
      await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      console.warn("Could not remove temporary test directory:", temp, error);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
  process.exitCode = await runWithTestTemp([vitest, ...process.argv.slice(2)]);
}
