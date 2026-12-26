import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { dockerCreateCommand, dockerEnv } from "@/server/deploy/remote";
import { parseEnvFile, renderEnvFile } from "@/server/deploy/runtime";

const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";

const SINGLE = {
  QUOTED: '"abc"',
  APOSTROPHE: "it's 'quoted'",
  SLASHES: String.raw`C:\new\\dir\ "x" \n`,
  DOLLAR: "$HOME ${PATH} $(id) `id`",
  HASH: "#not a comment # here",
  SPACES: "  leading and trailing  ",
  EQUALS: "a=b==",
  UNICODE: "héllo ✓",
};
const MULTI = {
  PEM: "-----BEGIN KEY-----\nab+/=\n-----END KEY-----\n",
  // Git Bash on Windows drops carriage returns from scripts; the Linux bash that runs these does not.
  ...(process.platform === "win32" ? {} : { CRLF: "one\r\ntwo\rthree" }),
  TRICKY: "' \"$x\" \\\n#\n  indented\\",
};

/** Run the create command against a `docker` that reports what the real CLI would be given. */
function received(env: Record<string, string>) {
  const create = dockerCreateCommand({ container: "egg-demo", image: "egg-demo:1", env, hostPort: null, containerPort: null });
  const script = [
    "set -euo pipefail",
    "docker() {",
    "  while [ $# -gt 0 ]; do",
    // As docker/cli's kvfile parser: each line is one KEY=value, taken literally.
    '    case "$1" in',
    `      --env-file) while IFS= read -r line; do printf '%s\\0' "$line"; done < "$2"; shift;;`,
    // `-e KEY` takes the value from the CLI's environment.
    `      -e) printf '%s=%s\\0' "$2" "\${!2}"; shift;;`,
    "    esac",
    "    shift",
    "  done",
    "}",
    create,
  ].join("\n");
  const out = spawnSync(bash, ["-s"], { input: script, encoding: "utf8" });
  expect(out.stderr).toBe("");
  expect(out.status).toBe(0);
  return Object.fromEntries(out.stdout.split("\0").filter(Boolean).map((entry) => {
    const at = entry.indexOf("=");
    return [entry.slice(0, at), entry.slice(at + 1)];
  }));
}

describe("release variables", () => {
  it("reads back exactly what the variables file was made from, including newlines", () => {
    const vars = { ...SINGLE, ...MULTI };
    expect(parseEnvFile(renderEnvFile(vars))).toEqual(vars);
    // systemd does not decode \n inside double quotes, so a newline must be written as itself.
    expect(renderEnvFile({ A: "1\n2" })).toBe('A="1\n2"\n');
  });

  it("decodes a file written by an earlier release, which wrote newlines as \\n", () => {
    const old = 'PEM="a\\nb"\nPATHLIKE="C:\\\\new \\"x\\""\n';
    expect(parseEnvFile(old)).toEqual({ PEM: "a\nb", PATHLIKE: 'C:\\new "x"' });
    expect(parseEnvFile("\n")).toEqual({});
    expect(() => parseEnvFile("A=unquoted\n")).toThrow("not in the expected format");
  });

  it("gives Docker every value unchanged and leaves out empty ones", () => {
    const vars = { ...SINGLE, ...MULTI };
    expect(received({ ...vars, EMPTY: "" })).toEqual(vars);
    expect(received({})).toEqual({});
    const create = dockerCreateCommand({ container: "egg-demo", image: "egg-demo:1", env: { A: "1\r\n2" }, hostPort: null, containerPort: null });
    expect(create.startsWith("A='1\r\n2' 'docker' 'create' ")).toBe(true);
    expect(create).toContain("'-e' 'A'");
  });

  it("refuses values that cannot be passed unchanged", () => {
    expect(() => dockerEnv({ A: "x\0y" })).toThrow("NUL");
    expect(() => renderEnvFile({ A: "x\0y" })).toThrow("NUL");
    expect(() => dockerEnv({ DOCKER_HOST: "a\nb" })).toThrow("DOCKER_HOST");
    expect(dockerEnv({ DOCKER_HOST: "tcp://db:1" }).lines).toEqual(["DOCKER_HOST=tcp://db:1"]);
  });
});
