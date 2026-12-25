import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dockerTeardownLines } from "@/server/deploy/remote";

const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
const shellPath = (value: string) => value.replaceAll("\\", "/");

type FakeContainer = { image: string; composeProject?: string };

/** Runs the teardown against a fake Docker and returns the names of the containers that are left. */
function teardown(slug: string, scope: string | undefined, containers: Record<string, FakeContainer>) {
  const root = mkdtempSync(path.join(tmpdir(), "egg-docker-teardown-"));
  try {
    const state = path.join(root, "containers");
    mkdirSync(state);
    // A container is a file named after it, holding its id, image and Compose project.
    Object.entries(containers).forEach(([name, c], i) =>
      writeFileSync(path.join(state, name), `id${i}\n${c.image}\n${c.composeProject ?? ""}\n`)
    );
    const removedImages = path.join(root, "removed-images");
    const images = Object.values(containers).map((c) => c.image).filter(Boolean);

    const fakeDocker = [
      `state=${shellQuote(shellPath(state))}`,
      "field() { sed -n \"$2p\" \"$state/$1\"; }",
      "docker() {",
      "  case \"$1\" in",
      "    ps)",
      "      shift; all=; quiet=; format=; label=",
      "      while [ $# -gt 0 ]; do case \"$1\" in",
      "        -a) all=1 ;; -q) quiet=1 ;; -aq) all=1; quiet=1 ;;",
      "        --format) format=$2; shift ;;",
      "        --filter) label=${2#label=com.docker.compose.project=}; shift ;;",
      "        *) return 23 ;;",
      "      esac; shift; done",
      // Every seeded container is stopped, so only -a lists them.
      "      [ -n \"$all\" ] || return 0",
      "      for file in \"$state\"/*; do",
      "        [ -e \"$file\" ] || continue; n=${file##*/}",
      "        [ -z \"$label\" ] || [ \"$(field \"$n\" 3)\" = \"$label\" ] || continue",
      // As Docker does: -q wins over --format and prints ids.
      "        if [ -n \"$quiet\" ]; then field \"$n\" 1; elif [ \"$format\" = '{{.Names}}' ]; then echo \"$n\"; else return 23; fi",
      "      done ;;",
      "    container)",
      "      [ \"$2 $3 $4\" = 'inspect --format {{.Config.Image}}' ] && [ -n \"$(field \"$5\" 2)\" ] || return 1",
      "      field \"$5\" 2 ;;",
      "    rm)",
      "      for file in \"$state\"/*; do",
      "        n=${file##*/}",
      "        if [ \"$n\" = \"$4\" ] || [ \"$(field \"$n\" 1)\" = \"$4\" ]; then rm -f \"$file\"; fi",
      "      done ;;",
      `    images) printf '%s\\n' ${images.map(shellQuote).join(" ")} ;;`,
      `    rmi) echo "$3" >> ${shellQuote(shellPath(removedImages))} ;;`,
      "    network) ;;",
      "    *) return 23 ;;",
      "  esac",
      "}",
    ].join("\n");

    // cleanupOwnedProject runs these lines under the strictest shell options.
    const result = spawnSync(bash, ["-c", `set -euo pipefail\n${fakeDocker}\n${dockerTeardownLines(slug, scope)}`], {
      encoding: "utf8",
      timeout: 30_000,
    });
    return {
      status: result.status,
      stderr: result.stderr,
      left: readdirSync(state).sort(),
      removedImages: existsSync(removedImages) ? readFileSync(removedImages, "utf8").trim().split(/\r?\n/).sort() : [],
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** A container created from its own project's release image, as Egg creates them. */
const app = (repository: string, tag = "11111111"): FakeContainer => ({ image: `${repository}:${tag}` });

describe("dockerTeardownLines", () => {
  const S = "0a1b2c3d";
  const T = "9f8e7d6c";

  it("removes this project's containers and leaves every other project's", () => {
    const own = `egg-demo-${S}`;
    const others: Record<string, FakeContainer> = {
      // Projects whose slug is `demo-<scope of this one>-pv`: their live names read like previews of `demo`.
      [`egg-demo-${S}-pv-${S}`]: app(`egg-demo-${S}-pv-${S}`),
      [`egg-demo-${S}-pv-${S}.previous`]: app(`egg-demo-${S}-pv-${S}`),
      [`egg-demo-${S}-pv-${T}`]: app(`egg-demo-${S}-pv-${T}`),
      [`egg-demo-${T}`]: app(`egg-demo-${T}`),
      [`egg-demo-${T}-pv-deadbeef`]: app(`egg-demo-${T}`, "pv-deadbeef"),
      [`egg-demo-pv-deadbeef-${S}`]: app(`egg-demo-pv-deadbeef-${S}`),
      [`egg-demo-app-${S}`]: app(`egg-demo-app-${S}`),
      [`eggdb-demo-${S}`]: { image: "postgres:17-alpine", composeProject: `eggdb-demo-${S}` },
    };
    const result = teardown("demo", S, {
      [own]: app(own),
      [`${own}.previous`]: app(own, "22222222"),
      [`${own}-pv-deadbeef`]: app(own, "pv-deadbeef"),
      [`${own}-pv-deadbeef.previous`]: app(own, "pv-deadbeef"),
      [`${own}-db-1`]: { image: "postgres:17", composeProject: own },
      ...others,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.left).toEqual(Object.keys(others).sort());
    expect(result.removedImages).toEqual([`${own}:11111111`, `${own}:22222222`, `${own}:pv-deadbeef`, `${own}:pv-deadbeef`]);
  });

  it("leaves another project's preview when this slug reads like that preview's name", () => {
    // `demo-<S>-pv` on scope T is named exactly like a preview of `demo` on scope S.
    const own = `egg-demo-${S}-pv-${T}`;
    const others = { [`egg-demo-${S}-pv-11112222`]: app(`egg-demo-${S}`, "pv-11112222") };
    const result = teardown(`demo-${S}-pv`, T, { [own]: app(own), ...others });
    expect(result.status, result.stderr).toBe(0);
    expect(result.left).toEqual(Object.keys(others));

    // The preview whose release id starts with T has that very name: it is demo's, so it stays.
    const preview = { [own]: app(`egg-demo-${S}`, `pv-${T}`) };
    expect(teardown(`demo-${S}-pv`, T, preview).left).toEqual([own]);
  });

  it("leaves a project whose slug ends like a preview, for names without a server scope", () => {
    const others = { "egg-demo-pv-deadbeef": app("egg-demo-pv-deadbeef") };
    const result = teardown("demo", undefined, { "egg-demo": app("egg-demo"), ...others });
    expect(result.status, result.stderr).toBe(0);
    expect(result.left).toEqual(Object.keys(others));
  });

  it("keeps a container whose image cannot be read, and finishes the cleanup", () => {
    const result = teardown("demo", S, { [`egg-demo-${S}`]: { image: "" }, [`egg-demo-${S}.previous`]: app(`egg-demo-${S}`) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.left).toEqual([`egg-demo-${S}`]);
  });
});
