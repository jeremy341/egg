import { describe, expect, it } from "vitest";
import { cleanupOwnedProject, dockerTeardownLines, removeProject } from "@/server/deploy/remote";

describe("account and project cleanup", () => {
  it("tears down the containers, images and network of this server's scope", () => {
    const script = cleanupOwnedProject({ home: "/root", slug: "sample-app", units: [], unitDir: "/units", docker: true, scope: "ab12" });
    expect(script).toContain("label=com.docker.compose.project=egg-sample-app-ab12");
    expect(script).toContain("'^egg-sample-app-ab12(-pv-[0-9a-f]{8})?(\\.previous)?$'");
    expect(script).toContain("'^egg-sample-app-ab12:'");
    expect(script).toContain("docker network rm -- 'egg-sample-app-ab12_default'");
  });
});

describe("dockerTeardownLines quoting", () => {
  it("quotes the compose label filter and the name-matching patterns", () => {
    const script = dockerTeardownLines("sample-app");
    expect(script).toContain("--filter 'label=com.docker.compose.project=egg-sample-app'");
    expect(script).toContain("grep -E '^egg-sample-app(-pv-[0-9a-f]{8})?(\\.previous)?$'");
    expect(script).toContain("grep -E '^egg-sample-app:'");
    expect(script).toContain("docker network rm -- 'egg-sample-app_default'");
    // The old unquoted forms must be gone.
    expect(script).not.toContain("--filter label=");
    expect(script).not.toContain("network rm -- egg-");
  });

  it("escapes regex dots in a scope so grep matches the literal name", () => {
    // Slugs never contain dots, but the helper accepts any scope the DOCKER_NAME rule allows.
    const script = dockerTeardownLines("sample-app", "a.b");
    expect(script).toContain("grep -E '^egg-sample-app-a\\.b(-pv-[0-9a-f]{8})?(\\.previous)?$'");
    expect(script).toContain("grep -E '^egg-sample-app-a\\.b:'");
    expect(script).toContain("'label=com.docker.compose.project=egg-sample-app-a.b'");
  });

  it("refuses names that could break out of the quoted words", () => {
    expect(() => dockerTeardownLines("sample-app", "x y")).toThrow("The container name is not valid.");
    expect(() => dockerTeardownLines("sample-app", "x;rm")).toThrow("The container name is not valid.");
    expect(() => dockerTeardownLines("Sample-App")).toThrow("The container name is not valid.");
  });

  it("is still included in a whole-project removal for Docker projects", () => {
    const script = removeProject({
      home: "/root",
      slug: "sample-app",
      unit: "egg-sample-app.service",
      unitDir: "/etc/systemd/system",
      deleteData: false,
      docker: true,
    });
    expect(script).toContain("--filter 'label=com.docker.compose.project=egg-sample-app'");
  });
});
