import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { BuildError, MAX_LOG_LINE_CHARS, runBuildProcess } from "@/server/deploy/build";

const dir = mkdtempSync(path.join(tmpdir(), "egg-build-proc-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const MARKER = "… [truncated]";
const run = (script: string, opts: Parameters<typeof runBuildProcess>[2] = {}) =>
  runBuildProcess(process.execPath, ["-e", script], opts);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("runBuildProcess output bounds", () => {
  it("caps a single enormous line instead of accumulating it without limit", async () => {
    const lines: string[] = [];
    const code = await run("process.stdout.write('a'.repeat(2 * 1024 * 1024))", {
      onLine: (l) => lines.push(l),
    });
    expect(code).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0].length).toBeLessThanOrEqual(MAX_LOG_LINE_CHARS + MARKER.length);
    expect(lines[0].endsWith(MARKER)).toBe(true);
  });

  it("still emits short lines that follow a truncated one", async () => {
    const lines: string[] = [];
    const code = await run("process.stdout.write('a'.repeat(2 * 1024 * 1024) + '\\ntail\\n')", {
      onLine: (l) => lines.push(l),
    });
    expect(code).toBe(0);
    expect(lines).toHaveLength(2);
    expect(lines[0].endsWith(MARKER)).toBe(true);
    expect(lines[1]).toBe("tail");
  });

  it("keeps multi-byte characters intact across pipe chunks", async () => {
    const lines: string[] = [];
    const code = await run("process.stdout.write('€'.repeat(3000))", { onLine: (l) => lines.push(l) });
    expect(code).toBe(0);
    expect(lines.join("")).toBe("€".repeat(3000));
  });
});

describe("runBuildProcess cancellation and timeouts", () => {
  it("rejects an already-aborted signal without starting the child", async () => {
    const marker = path.join(dir, "should-not-exist");
    const controller = new AbortController();
    controller.abort();
    await expect(run(
      `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`,
      { signal: controller.signal }
    )).rejects.toThrow();
    await wait(150);
    expect(existsSync(marker)).toBe(false);
  });

  it("kills a running process when the deployment is canceled", async () => {
    const controller = new AbortController();
    let abortedAt: number | null = null;
    const running = run("process.stdout.write('ready\\n'); setTimeout(() => {}, 1500)", {
      signal: controller.signal,
      onLine: (line) => {
        if (line === "ready") {
          abortedAt = Date.now();
          controller.abort();
        }
      },
    });

    await expect(running).rejects.toBeInstanceOf(BuildError);
    expect(abortedAt).not.toBeNull();
    expect(Date.now() - (abortedAt ?? 0)).toBeLessThan(1000);
  });

  it("removes the abort listener once the child closes", async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, "addEventListener");
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    expect(await run("", { signal: controller.signal })).toBe(0);
    expect(add).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
    expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0][1]);
  });

  it("removes the abort listener when the child fails to start", async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    await expect(runBuildProcess("this-command-does-not-exist-egg-test", [], { signal: controller.signal }))
      .rejects.toThrow();
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("kills and rejects a process that exceeds its timeout", async () => {
    await expect(run("setInterval(() => {}, 1000)", { timeoutMs: 50 }))
      .rejects.toBeInstanceOf(BuildError);
  });

  it("also stops a helper that still holds the output, as git-remote-http does", async () => {
    // Windows ties an attached helper to its parent, so it is detached there; elsewhere it stays in the group.
    const helper = `const h = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"],
      { stdio: "inherit", detached: process.platform === "win32" });
      console.log(h.pid); setInterval(() => {}, 1000);`;
    const controller = new AbortController();
    let pid = 0;
    await expect(run(helper, {
      signal: controller.signal,
      onLine: (line) => {
        pid = Number(line);
        controller.abort();
      },
    })).rejects.toThrow("canceled");
    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 });
  }, 30_000);
});
