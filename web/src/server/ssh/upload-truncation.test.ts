import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { NestSession } from "@/server/ssh/connection";

test("an upload cut off part way is not moved into place", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "egg-upload-"));
  try {
    const local = path.join(dir, "local");
    const remote = path.join(dir, "remote");
    writeFileSync(local, "0123456789");
    let command = "";
    await NestSession.prototype.uploadFile.call(
      { exec: async (c: string) => { command = c; return { code: 0, stdout: "", stderr: "" }; } } as unknown as NestSession,
      local,
      remote
    );
    // A dropped connection ends the remote `cat` cleanly, with only part of the file.
    expect(spawnSync("bash", ["-c", command], { input: "01234" }).status).not.toBe(0);
    expect(existsSync(remote)).toBe(false);
    expect(spawnSync("bash", ["-c", command], { input: "0123456789" }).status).toBe(0);
    expect(existsSync(remote)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
