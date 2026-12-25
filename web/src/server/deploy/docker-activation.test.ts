import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dockerActivationScript, dockerCreateCommand, stopUnit } from "@/server/deploy/remote";

const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
const shellPath = (value: string) => value.replaceAll("\\", "/");

function activateWithFakeServices({
  createFails = false,
  failRenameOf = [] as string[],
  oldCannotBeRemoved = false,
  oldCannotBeStopped = false,
  inspectFailsAfterRename = false,
  containers = { "egg-demo": "live release" } as Record<string, string>,
} = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "egg-docker-activation-"));
  try {
    const state = shellPath(path.join(root, "containers"));
    const trace = shellPath(path.join(root, "trace"));
    const restarted = shellPath(path.join(root, "restarted"));
    const renamed = shellPath(path.join(root, "renamed"));
    mkdirSync(path.join(root, "containers"), { recursive: true });
    for (const [name, contents] of Object.entries(containers)) writeFileSync(path.join(root, "containers", name), contents);

    // A container is a file named after it, so create and rename collide on a taken name as Docker's do.
    const fakeServices = [
      `state=${shellQuote(state)}`,
      `trace=${shellQuote(trace)}`,
      "docker() {",
      "  case \"$1\" in",
      `    container) ${inspectFailsAfterRename ? `[ ! -e ${shellQuote(renamed)} ] && ` : ""}[ -e "$state/$3" ] ;;`,
      "    create)",
      "      name=; previous=",
      "      for arg in \"$@\"; do if [ \"$previous\" = --name ]; then name=$arg; break; fi; previous=$arg; done",
      "      printf 'create:%s\\n' \"$name\" >> \"$trace\"",
      "      [ \"$name\" = egg-demo-next ] && [ ! -e \"$state/$name\" ] || return 21",
      `      [ ${createFails ? "1" : "0"} = 1 ] && return 22`,
      "      printf 'candidate release' > \"$state/$name\"",
      "      ;;",
      "    rm)",
      "      printf 'remove:%s\\n' \"$4\" >> \"$trace\"",
      `      [ ${oldCannotBeRemoved ? "1" : "0"} = 1 ] && [ "$4" = egg-demo.previous ] && return 26`,
      "      rm -f \"$state/$4\"",
      "      ;;",
      "    rename)",
      "      printf 'rename:%s:%s\\n' \"$2\" \"$3\" >> \"$trace\"",
      `      case ${shellQuote(` ${failRenameOf.join(" ")} `)} in *" $2 "*) return 25 ;; esac`,
      "      [ -e \"$state/$2\" ] && [ ! -e \"$state/$3\" ] || return 25",
      "      mv \"$state/$2\" \"$state/$3\"",
      `      : > ${shellQuote(renamed)}`,
      "      ;;",
      "    stop)",
      "      printf 'stop:%s\\n' \"$3\" >> \"$trace\"",
      `      [ ${oldCannotBeStopped ? "1" : "0"} = 0 ] || return 27`,
      "      ;;",
      "    *) return 23 ;;",
      "  esac",
      "}",
      "systemctl() {",
      "  printf 'restart:%s:%s\\n' \"$1\" \"$2\" >> \"$trace\"",
      "  [ \"$(cat \"$state/egg-demo\")\" = 'candidate release' ] || return 24",
      `  : > ${shellQuote(restarted)}`,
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
      /** Every container that is left, by name. */
      containers: Object.fromEntries(
        readdirSync(path.join(root, "containers")).map((name) => [name, readFileSync(path.join(root, "containers", name), "utf8")])
      ),
      restarted: existsSync(restarted),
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
    const result = activateWithFakeServices({ createFails: true });

    expect(result.status).not.toBe(0);
    expect(result.containers).toEqual({ "egg-demo": "live release" });
    expect(result.restarted).toBe(false);
    // A candidate left by an interrupted switch is cleared before the new one is created.
    expect(result.trace).toEqual(["remove:egg-demo-next", "create:egg-demo-next"]);
  });

  it("replaces the live container with the candidate before restarting its service", () => {
    const result = activateWithFakeServices();

    expect(result.status).toBe(0);
    expect(result.containers).toEqual({ "egg-demo": "candidate release" });
    expect(result.restarted).toBe(true);
    // The old container is removed only once the new one holds its name.
    expect(result.trace).toEqual([
      "remove:egg-demo-next",
      "create:egg-demo-next",
      "remove:egg-demo.previous",
      "rename:egg-demo:egg-demo.previous",
      "rename:egg-demo-next:egg-demo",
      "remove:egg-demo.previous",
      "restart:restart:egg-demo.service",
    ]);
  });

  it.each([
    ["the new container cannot take the live name", "egg-demo-next"],
    ["the old container cannot be set aside", "egg-demo"],
  ])("leaves the live release under its name when %s", (_case, failRenameOf) => {
    const result = activateWithFakeServices({ failRenameOf: [failRenameOf] });

    expect(result.status).not.toBe(0);
    expect(result.containers).toEqual({ "egg-demo": "live release" });
    expect(result.restarted).toBe(false);
  });

  it("keeps the set-aside release when it cannot be given its name back", () => {
    const result = activateWithFakeServices({ failRenameOf: ["egg-demo.previous"], containers: { "egg-demo.previous": "live release" } });

    expect(result.status).not.toBe(0);
    expect(result.containers).toEqual({ "egg-demo.previous": "live release" });
  });

  it("keeps both containers when neither rename back nor forward works", () => {
    const result = activateWithFakeServices({ failRenameOf: ["egg-demo-next", "egg-demo.previous"] });

    expect(result.status).not.toBe(0);
    expect(result.containers).toEqual({ "egg-demo.previous": "live release", "egg-demo-next": "candidate release" });
    expect(result.restarted).toBe(false);
  });

  it("stops the old container when it cannot be removed", () => {
    const result = activateWithFakeServices({ oldCannotBeRemoved: true });

    expect(result.status).toBe(0);
    expect(result.containers).toEqual({ "egg-demo": "candidate release", "egg-demo.previous": "live release" });
    expect(result.trace).toContain("stop:egg-demo.previous");
    expect(result.restarted).toBe(true);
  });

  it("puts the old release back when its container can be neither removed nor stopped", () => {
    const result = activateWithFakeServices({ oldCannotBeRemoved: true, oldCannotBeStopped: true });

    expect(result.status).not.toBe(0);
    expect(result.containers).toEqual({ "egg-demo": "live release" });
    expect(result.restarted).toBe(false);
  });

  it("still removes the old container when Docker stops answering inspect mid-switch", () => {
    const result = activateWithFakeServices({ inspectFailsAfterRename: true });

    expect(result.status).toBe(0);
    expect(result.containers).toEqual({ "egg-demo": "candidate release" });
  });

  it("restores a release that an interrupted switch set aside, even when the next one fails", () => {
    const result = activateWithFakeServices({
      createFails: true,
      containers: { "egg-demo.previous": "live release", "egg-demo-next": "half-switched release" },
    });

    expect(result.status).not.toBe(0);
    expect(result.containers).toEqual({ "egg-demo": "live release" });
  });

  it.each([
    ["between the two renames", { "egg-demo.previous": "live release", "egg-demo-next": "half-switched release" }],
    ["before the old container was removed", { "egg-demo": "unfinished release", "egg-demo.previous": "live release" }],
  ])("completes the next switch after one was interrupted %s", (_case, containers) => {
    const result = activateWithFakeServices({ containers });

    expect(result.status).toBe(0);
    expect(result.containers).toEqual({ "egg-demo": "candidate release" });
    expect(result.restarted).toBe(true);
  });
});

describe("stopUnit", () => {
  it("also stops a container that an interrupted switch left set aside", () => {
    const fakeServices = "systemctl() { :; }\ndocker() { printf 'docker:%s:%s\\n' \"$1\" \"$2\"; }";
    // Only the fake's own lines go to stdout: the script sends docker's output to /dev/null.
    const script = stopUnit("egg-demo.service", "egg-demo").replaceAll(">/dev/null 2>&1", "");
    const result = spawnSync(bash, ["-c", `${fakeServices}\n${script}`], { encoding: "utf8", timeout: 10_000 });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("docker:stop:egg-demo\n");
    expect(result.stdout).toContain("docker:stop:egg-demo.previous\n");
  });
});
