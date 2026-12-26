import { describe, expect, it } from "vitest";
import { RELEASE_COMMAND_TIMEOUT_SECONDS } from "@/lib/release-command";
import { reviewConfig } from "@/server/config-security";
import { releaseEnvFile } from "@/server/deploy/container-build";
import {
  dockerReleaseCommandScript,
  nativeReleaseCommandScript,
  releaseCommandFailure,
  renderReleaseEnv,
} from "@/server/deploy/release-command";

const RELEASE = "11111111-2222-3333-4444-555555555555";
const HOME = "/home/nest";

describe("release command scripts", () => {
  it("runs a native command in the new release folder, under a timeout and a scope, and removes its variables", () => {
    const script = nativeReleaseCommandScript({
      home: HOME,
      slug: "shop",
      releaseId: RELEASE,
      command: "npm run migrate && echo 'done' $HOME",
      memoryMb: 512,
      cpus: 1.5,
    });
    expect(script).toContain(`cd -- '/home/nest/.egg/shop/releases/${RELEASE}'`);
    expect(script).toContain(`. '${releaseEnvFile(HOME, "shop", RELEASE)}'`);
    expect(script).toContain(`rm -f -- '${releaseEnvFile(HOME, "shop", RELEASE)}'`);
    expect(script).toContain(`'systemd-run' '--scope'`);
    expect(script).toContain(`'--unit=egg-release-11111111'`);
    expect(script).toContain(`'--property=MemoryMax=512M'`);
    expect(script).toContain(`'--property=CPUQuota=150%'`);
    expect(script).toContain(`'timeout' '-s' 'TERM' '${RELEASE_COMMAND_TIMEOUT_SECONDS}' 'bash' '-lc'`);
    // The user's text is passed as one quoted argument, so its quotes and variables are not expanded here.
    expect(script).toContain(`'npm run migrate && echo '\\''done'\\'' $HOME'`);
  });

  it("puts the venv on PATH for Python projects and leaves the memory ceiling out when there is none", () => {
    const script = nativeReleaseCommandScript({
      home: HOME,
      slug: "api",
      releaseId: RELEASE,
      command: "python manage.py migrate",
      pathPrefix: `/home/nest/.egg/api/releases/${RELEASE}/.venv/bin`,
      cpus: 1,
    });
    expect(script).toContain(`export PATH='/home/nest/.egg/api/releases/${RELEASE}/.venv/bin':"$PATH"`);
    expect(script).not.toContain("MemoryMax");
  });

  it("runs a Docker command in a one-off container from the new image, with the app's env file and networks", () => {
    const script = dockerReleaseCommandScript({
      container: "egg-shop-release",
      image: "egg-shop:abc",
      envFile: "/home/nest/.egg/shop/env/abc.env",
      command: "./migrate.sh",
      volumes: ["egg-shop_data:/data"],
      networks: ["egg-shop_default", "eggdb-main-x_default"],
      memoryMb: 256,
      cpus: 0.5,
      pidsLimit: 512,
    });
    expect(script).toContain(`'--entrypoint' 'sh' 'egg-shop:abc' '-lc' './migrate.sh'`);
    expect(script).toContain(`'--env-file' '/home/nest/.egg/shop/env/abc.env'`);
    expect(script).toContain(`'-v' 'egg-shop_data:/data'`);
    expect(script).toContain(`'--memory=256m'`);
    expect(script).toContain(`docker network connect 'eggdb-main-x_default' 'egg-shop-release'`);
    // Killed by timeout, the client stops, but the EXIT trap removes the container so it cannot keep running.
    expect(script).toContain(`timeout -s TERM ${RELEASE_COMMAND_TIMEOUT_SECONDS} docker start -a 'egg-shop-release'`);
    expect(script).toContain(`trap 'docker rm -f '\\''egg-shop-release'\\'' >/dev/null 2>&1' EXIT`);
    expect(script).not.toMatch(/ -p /);
  });

  it("gives the release variables the app's own NODE_ENV, and PORT and HOST for web apps", () => {
    const env = renderReleaseEnv({ DATABASE_URL: "postgres://x", NODE_ENV: "development" }, 3000);
    expect(env).toContain("export DATABASE_URL='postgres://x'\n");
    expect(env).toContain("export NODE_ENV='production'\n");
    expect(env).toContain("export PORT='3000'\n");
    expect(env).toContain("export HOST='0.0.0.0'\n");
    expect(renderReleaseEnv({}, null)).not.toContain("PORT");
  });

  it("explains a timeout and any other exit, and says the current release is still running", () => {
    expect(releaseCommandFailure(124)).toBe(
      "The release command took longer than 10 minutes and was stopped. The current release is still running."
    );
    expect(releaseCommandFailure(1)).toBe("The release command failed (exit 1). The current release is still running.");
  });
});

describe("release command secret review", () => {
  it("flags a credential written into the release command as a plaintext secret", () => {
    const findings = reviewConfig({
      installCommand: null,
      buildCommand: null,
      startCommand: null,
      releaseCommand: "node migrate.js --password=k7Qz9pVw2LmX",
      prebuiltImage: null,
      statusKey: null,
      homepageFeed: false,
      buildCacheEnabled: false,
    });
    expect(findings).toContainEqual(
      expect.objectContaining({ kind: "plaintext_secret", fingerprint: "releaseCommand:0" })
    );
  });
});
