import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dockerActivationScript, dockerCreateCommand } from "@/server/deploy/remote";

const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
const shellPath = (value: string) => value.replaceAll("\\", "/");

function activateWithFakeServices(createFails: boolean) {
  const root = mkdtempSync(path.join(tmpdir(), "egg-docker-activation-"));
  try {
    const state = shellPath(path.join(root, "containers"));
    const trace = shellPath(path.join(root, "trace"));
    const live = path.join(root, "containers", "egg-demo");
    mkdirSync(path.dirname(live), { recursive: true });
    writeFileSync(live, "live release");

    const fakeServices = [
      `state=${shellQuote(state)}`,
      `trace=${shellQuote(trace)}`,
      "docker() {",
      "  case \"$1\" in",
      "    create)",
      "      name=; previous=",
      "      for arg in \"$@\"; do if [ \"$previous\" = --name ]; then name=$arg; break; fi; previous=$arg; done",
      "      printf 'create:%s\\n' \"$name\" >> \"$trace\"",
      "      [ \"$name\" = egg-demo-next ] || return 21",
      `      [ ${createFails ? "1" : "0"} = 1 ] && return 22`,
      "      printf 'candidate release' > \"$state/$name\"",
      "      ;;",
      "    rm)",
      "      printf 'remove:%s\\n' \"$4\" >> \"$trace\"",
      "      rm -f \"$state/$4\"",
      "      ;;",
      "    rename)",
      "      printf 'rename:%s:%s\\n' \"$2\" \"$3\" >> \"$trace\"",
      "      mv \"$state/$2\" \"$state/$3\"",
      "      ;;",
      "    *) return 23 ;;",
      "  esac",
      "}",
      "systemctl() {",
      "  printf 'restart:%s:%s\\n' \"$1\" \"$2\" >> \"$trace\"",
      "  [ \"$(cat \"$state/egg-demo\")\" = 'candidate release' ] || return 24",
      "  : > \"$state/restarted\"",
      "}",
    ].join("\n");

    const create = dockerCreateCommand({
      container: "egg-demo",
      image: "egg-demo:abc12345",
      envFile: "/srv/egg-demo/release.env",
      hostPort: null,
      containerPort: null,
    });
    const script = dockerActivationScript({
      unit: "egg-demo.service",
      container: "egg-demo",
      candidate: "egg-demo-next",
      create,
    });
    const result = spawnSync(bash, ["-c", `${fakeServices}\n${script}`], {
      encoding: "utf8",
      timeout: 10_000,
    });

    return {
      status: result.status,
      activeContents: existsSync(live) ? readFileSync(live, "utf8") : null,
      restarted: existsSync(path.join(root, "containers", "restarted")),
      trace: existsSync(trace) ? readFileSync(trace, "utf8").trim().split(/\r?\n/) : [],
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("dockerActivationScript", () => {
  it("fails closed when the create command does not stage a container name", () => {
    expect(() =>
      dockerActivationScript({
        unit: "egg-demo.service",
        container: "egg-demo",
        candidate: "egg-demo-next",
        create: "docker create --name=egg-demo egg-demo:abc12345",
      })
    ).toThrow();
  });

  it("keeps the live container when creating its candidate fails", () => {
    const result = activateWithFakeServices(true);

    expect(result.status).not.toBe(0);
    expect(result.activeContents).toBe("live release");
    expect(result.restarted).toBe(false);
    // A candidate left by an interrupted switch is cleared before the new one is created.
    expect(result.trace).toEqual(["remove:egg-demo-next", "create:egg-demo-next"]);
  });

  it("replaces the live container with the candidate before restarting its service", () => {
    const result = activateWithFakeServices(false);

    expect(result.status).toBe(0);
    expect(result.activeContents).toBe("candidate release");
    expect(result.restarted).toBe(true);
    expect(result.trace).toEqual([
      "remove:egg-demo-next",
      "create:egg-demo-next",
      "remove:egg-demo",
      "rename:egg-demo-next:egg-demo",
      "restart:restart:egg-demo.service",
    ]);
  });
});
