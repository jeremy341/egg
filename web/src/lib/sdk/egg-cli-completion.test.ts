import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { COMMANDS, run } from "../../../scripts/egg-cli.mjs";

async function execute(argv: string[]) {
  let output = "";
  let error = "";
  const fetch = vi.fn(() => {
    throw new Error("completion attempted a server request");
  });
  const code = await run(argv, {
    env: { EGG_TOKEN: "egg_secret_token_value" },
    fetch,
    // Piped, as in `source <(egg completion bash)`: the script must still come out as a script.
    stdout: { isTTY: false, write: (chunk: string) => void (output += chunk) },
    stderr: { write: (chunk: string) => void (error += chunk) },
  });
  return { code, output, error, fetch };
}

const bashWorks = spawnSync("bash", ["-s"], { input: "type compgen complete >/dev/null", encoding: "utf8" }).status === 0;
const pwshWorks = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]).status === 0;

const CASES: [string, string[] | null][] = [
  ["egg pro", ["projects"]],
  ["egg env sha", ["shared"]],
  ["egg env shared ", ["list", "add", "replace", "delete"]],
  ["egg projects create --na", ["--name"]],
  ["egg deploy create myapp --ti", ["--timeout"]],
  ["egg --url https://x.test env shared r", ["replace"]],
  ["egg completion p", ["powershell"]],
];

describe("egg completion", () => {
  it.each(["bash", "zsh", "powershell"])("prints a %s script without a token or server", async (shell) => {
    const result = await execute(["completion", shell]);
    expect(result).toMatchObject({ code: 0, error: "" });
    expect(result.fetch).not.toHaveBeenCalled();
    expect(result.output).not.toContain("egg_secret_token_value");
    // Every command's last word is offered after the words before it.
    for (const { name } of COMMANDS as { name: string }[]) expect(result.output).toContain(name.split(" ").at(-1));

    const wrapped = await execute(["completion", shell, "--json"]);
    expect(JSON.parse(wrapped.output)).toEqual({ shell, script: result.output });
  });

  it("refuses a shell it has no script for", async () => {
    const result = await execute(["completion", "fish"]);
    expect(result.code).toBe(2);
    expect(result.error).toContain("bash, zsh, powershell");
  });

  it.skipIf(!bashWorks)("completes commands and options in bash", async () => {
    const { output } = await execute(["completion", "bash"]);
    const probes = CASES.map(([line]) => {
      const words = line.split(" ").map((word) => `'${word}'`);
      return `COMP_WORDS=(${words.join(" ")}); COMP_CWORD=${words.length - 1}; _egg_completion; echo "\${COMPREPLY[*]}"`;
    });
    // Read from stdin, so no Windows path has to mean anything to bash.
    const result = spawnSync("bash", ["-s"], { input: `${output}\n${probes.join("\n")}\n`, encoding: "utf8" });
    expect(result.stderr).toBe("");
    expect(result.stdout.trimEnd().split("\n")).toEqual(CASES.map(([, expected]) => expected!.join(" ")));
  });

  it.skipIf(!pwshWorks)("completes commands and options in PowerShell", async () => {
    const { output } = await execute(["completion", "powershell"]);
    const dir = mkdtempSync(path.join(tmpdir(), "egg-completion-"));
    try {
      const probes = CASES.map(
        ([line]) => `(TabExpansion2 -inputScript '${line}' -cursorColumn ${line.length}).CompletionMatches.CompletionText -join ' '`,
      );
      const file = path.join(dir, "probe.ps1");
      writeFileSync(file, `${output}\n${probes.join("\n")}\n`);
      const result = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-File", file], { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trimEnd().split(/\r?\n/)).toEqual(CASES.map(([, expected]) => expected!.join(" ")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
