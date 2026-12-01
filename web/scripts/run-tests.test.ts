import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runWithTestTemp } from "./run-tests.mjs";

it.each([0, 7])("cleans the child's temp files after exit code %s", async (code) => {
  const base = await mkdtemp(join(tmpdir(), "egg-test-wrapper-"));
  try {
    const program = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const root = require('node:os').tmpdir();",
      "if (!(process.env.TMP === root && process.env.TEMP === root && process.env.TMPDIR === root)) process.exit(91);",
      "const file = fs.openSync(path.join(root, 'test.db'), 'w');",
      "fs.writeSync(file, 'fixture');",
      "process.exit(Number(process.argv[1]));",
    ].join(" ");
    await expect(runWithTestTemp(["-e", program, String(code)], base)).resolves.toBe(code);
    await expect(readdir(base)).resolves.toEqual([]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
