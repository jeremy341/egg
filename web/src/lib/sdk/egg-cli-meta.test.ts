import { describe, expect, it, vi } from "vitest";
import { run } from "../../../scripts/egg-cli.mjs";

async function execute(argv: string[]) {
  let output = "";
  let error = "";
  const fetch = vi.fn(() => {
    throw new Error("offline command attempted a server request");
  });
  const code = await run(argv, {
    env: {},
    fetch,
    stdout: { isTTY: true, write: (chunk: string) => void (output += chunk) },
    stderr: { write: (chunk: string) => void (error += chunk) },
  });
  return { code, output, error, fetch };
}

describe("offline meta commands", () => {
  it.each(["version", "commands", "exit-codes", "licenses", "root"])("runs %s without a token or server in text and JSON modes", async (command) => {
    const textResult = await execute([command]);
    expect(textResult.code).toBe(0);
    expect(textResult.output.length).toBeGreaterThan(0);
    expect(textResult.error).toBe("");
    expect(textResult.fetch).not.toHaveBeenCalled();

    const jsonResult = await execute([command, "--json"]);
    expect(jsonResult.code).toBe(0);
    expect(JSON.parse(jsonResult.output)).toBeDefined();
    expect(jsonResult.error).toBe("");
    expect(jsonResult.fetch).not.toHaveBeenCalled();
  });
});
