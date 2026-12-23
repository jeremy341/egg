import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The installer runs from the repository root, as a user would run it: `sh deploy/install.sh`.
const repo = path.resolve("..");
const envPath = path.join(repo, ".env");

// Git Bash on Windows and every Linux or macOS host have `sh`. Skip where it is missing.
const hasSh = spawnSync("sh", ["-c", "exit 0"]).status === 0;

function runInstaller(args: string[], env: Record<string, string | undefined> = {}) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith("AUTH_OIDC_") || key.startsWith("HACKCLUB_") || key.startsWith("EGG_")) delete childEnv[key];
  }
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete childEnv[key];
    else childEnv[key] = value;
  }
  return spawnSync("sh", ["deploy/install.sh", ...args], { cwd: repo, encoding: "utf8", env: childEnv });
}

describe("deploy/install.sh", { timeout: 60_000 }, () => {
  it.skipIf(!hasSh)("plans every step in a dry run and writes no .env", () => {
    const existed = existsSync(envPath);
    const result = runInstaller(["--dry-run", "--yes", "--domain", "example.com", "--signin", "password"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("dry run");
    expect(result.stdout).toContain("[1/6] Check the inputs");
    expect(result.stdout).toContain("[5/6] Start the stack");
    expect(result.stdout).toContain("docker compose up -d --build");
    expect(result.stdout).toContain("Nothing will be changed");
    expect(existsSync(envPath)).toBe(existed);
  });

  it.skipIf(!hasSh)("fails with a clear message for --signin oidc without the AUTH_OIDC_ values", () => {
    const existed = existsSync(envPath);
    const result = runInstaller(["--dry-run", "--yes", "--domain", "example.com", "--signin", "oidc"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("--signin oidc needs these environment variables set");
    expect(result.stderr).toContain("AUTH_OIDC_ISSUER");
    expect(result.stderr).toContain("AUTH_OIDC_CLIENT_SECRET");
    expect(existsSync(envPath)).toBe(existed);
  });

  it.skipIf(!hasSh)("refuses a URL where a host name is expected", () => {
    const result = runInstaller(["--dry-run", "--yes", "--domain", "https://example.com", "--signin", "password"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("is not a host name");
  });
});
