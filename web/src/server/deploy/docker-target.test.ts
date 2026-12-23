import { describe, expect, it, vi } from "vitest";
import { buildArgNames, checkDockerCapabilities, composeMainVolumes, deployDockerRelease, dockerfileBuildFlags, parseComposeMount, validateComposeSpec, validateResolvedCompose } from "./docker-target";

const capabilities = { engine: true, compose: true, nesting: true, cgroupLimits: true, disk: true, portMapping: true };

describe("Docker target foundation", () => {
  it("rejects unknown target capabilities before preparing a release", async () => {
    const target = { preflight: vi.fn().mockResolvedValue({ ...capabilities, nesting: null }), prepare: vi.fn(), check: vi.fn(), activate: vi.fn(), discard: vi.fn() };
    await expect(deployDockerRelease(target, { kind: "dockerfile", releaseId: "r1" })).rejects.toThrow();
    expect(target.prepare).not.toHaveBeenCalled();
  });
  it("requires Compose support only for Compose workloads", () => {
    expect(checkDockerCapabilities({ ...capabilities, compose: false }, "dockerfile")).toEqual([]);
    expect(checkDockerCapabilities({ ...capabilities, compose: false }, "compose")).toHaveLength(1);
  });
  it("keeps the live release untouched when candidate health fails", async () => {
    const target = { preflight: vi.fn().mockResolvedValue(capabilities), prepare: vi.fn().mockResolvedValue(undefined), check: vi.fn().mockResolvedValue(false), activate: vi.fn(), discard: vi.fn().mockResolvedValue(undefined) };
    await expect(deployDockerRelease(target, { kind: "dockerfile", releaseId: "r1" })).rejects.toThrow();
    expect(target.activate).not.toHaveBeenCalled();
    expect(target.discard).toHaveBeenCalledWith("r1");
  });
  it("rejects unsafe Compose services and release-local data mounts", () => {
    expect(validateComposeSpec({ services: { web: { privileged: true, volumes: ["./data:/data"], ports: ["0.0.0.0:80:80"] } } })).toEqual(expect.arrayContaining([expect.stringMatching(/privileged/), expect.stringMatching(/volume/), expect.stringMatching(/port/)]));
  });
  it("accepts explicitly selected loopback ports and declared persistent volumes", () => {
    expect(validateComposeSpec({ services: { web: { ports: ["127.0.0.1:8080:80"], volumes: ["data:/data"] }, db: {} }, volumes: { data: {} } })).toEqual([]);
  });
});

it("does not discard a candidate when activation has an ambiguous outcome", async () => {
  const target = { preflight: vi.fn().mockResolvedValue(capabilities), prepare: vi.fn().mockResolvedValue(undefined), check: vi.fn().mockResolvedValue(true), activate: vi.fn().mockRejectedValue(new Error("connection lost")), discard: vi.fn() };
  await expect(deployDockerRelease(target, { kind: "dockerfile", releaseId: "r1" })).rejects.toThrow();
  expect(target.discard).not.toHaveBeenCalled();
});

it("rejects unrecognized Compose features and interpolation", () => {
  expect(validateComposeSpec({ services: { web: { image: "${IMAGE}", network_mode: "host" } }, include: ["other.yml"] })).toHaveLength(3);
});

describe("Compose volume mounts", () => {
  it("parses a declared volume at an absolute path, with an optional :ro", () => {
    expect(parseComposeMount("data:/var/lib/app")).toEqual({ volume: "data", target: "/var/lib/app", readOnly: false });
    expect(parseComposeMount("data:/var/lib/app:ro")).toEqual({ volume: "data", target: "/var/lib/app", readOnly: true });
    expect(parseComposeMount("data:/var/lib/app/")).toEqual({ volume: "data", target: "/var/lib/app/", readOnly: false });
  });
  it("refuses every other shape", () => {
    expect(parseComposeMount("data:/app:/junk")).toBeNull();
    expect(parseComposeMount("data:/app:ro:rw")).toBeNull();
    expect(parseComposeMount("./data:/app")).toBeNull();
    expect(parseComposeMount("data:app")).toBeNull();
    expect(parseComposeMount("data:/")).toBeNull();
    expect(parseComposeMount("data:/../etc")).toBeNull();
    expect(parseComposeMount("data:/app//deep")).toBeNull();
    expect(parseComposeMount({ long: "syntax" })).toBeNull();
    expect(parseComposeMount("data")).toBeNull();
  });
  it("validates an unrenderable mount instead of deploying it as something else", () => {
    const input = (volumes: unknown[]) => ({ services: { web: { image: "img", volumes } }, volumes: { data: {} } });
    expect(validateResolvedCompose(input(["data:/app:/junk"]), { service: "web", containerPort: null, project: "egg-demo" }).errors)
      .toHaveLength(1);
    expect(validateComposeSpec(input(["data:/app:/junk"]))).toHaveLength(1);
  });
  it("renders exactly what was validated", () => {
    const resolved = { services: { web: { image: "img", volumes: ["data:/app:ro", "data:/storage"] } }, volumes: { data: {} } };
    expect(validateResolvedCompose(resolved, { service: "web", containerPort: null, project: "egg-demo" }).errors).toEqual([]);
    expect(composeMainVolumes(resolved, "web", "egg-demo")).toEqual(["egg-demo_data:/app:ro", "egg-demo_data:/storage"]);
  });
  it("never renders a mount the shared parse refused", () => {
    expect(() => composeMainVolumes({ services: { web: { image: "img", volumes: ["data:/app:/junk"] } } }, "web", "egg-demo"))
      .toThrow();
  });
});

describe("resolved Compose volumes", () => {
  const opts = { service: "web", containerPort: null, project: "egg-demo" };
  // Exactly what `docker compose -p egg-demo config --format json` emits for
  // a plain declared volume and its mounts.
  const resolved = (volumes: unknown, mounts: unknown[]) => ({
    services: { web: { image: "img", volumes: mounts } },
    volumes,
  });

  it("accepts the real long-syntax mounts and Egg-derived volume names", () => {
    const input = resolved({ data: { name: "egg-demo_data" } }, [{ type: "volume", source: "data", target: "/app", volume: {} }]);
    expect(validateResolvedCompose(input, opts).errors).toEqual([]);
    expect(composeMainVolumes(input, "web", "egg-demo")).toEqual(["egg-demo_data:/app"]);
  });

  it("refuses a declared volume pointing at another project's data", () => {
    expect(validateResolvedCompose(resolved({ data: { name: "egg-victim_data" } }, []), opts).errors)
      .toHaveLength(1);
  });

  it("refuses hand-written volume fields like driver_opts and labels", () => {
    expect(validateResolvedCompose(resolved({ data: { name: "egg-demo_data", driver_opts: { type: "none", device: "/", o: "bind" } } }, []), opts).errors)
      .toHaveLength(1);
    expect(validateResolvedCompose(resolved({ data: { name: "egg-demo_data", driver: "localfs" } }, []), opts).errors)
      .toHaveLength(1);
  });

  it("still tolerates a volume whose resolved name was omitted", () => {
    expect(validateResolvedCompose(resolved({ data: {} }, []), opts).errors).toEqual([]);
  });

  it("refuses external, foreign and undeclared networks, keeping joins project-scoped", () => {
    const net = (networks: unknown, serviceNetworks: unknown) => ({
      services: { web: { image: "img", networks: serviceNetworks } },
      networks,
    });
    // An external network joins something that already exists outside this project.
    expect(validateResolvedCompose(net({ shared: { name: "hostnet", external: true } }, ["shared"]), opts).errors)
      .toHaveLength(1);
    // A renamed network points somewhere other than this project's namespace.
    expect(validateResolvedCompose(net({ shared: { name: "egg-victim_shared" } }, ["shared"]), opts).errors)
      .toHaveLength(1);
    // Only bridge networks may be declared.
    expect(validateResolvedCompose(net({ shared: { name: "egg-demo_shared", driver: "host" } }, ["shared"]), opts).errors)
      .toHaveLength(1);
    // A service may only join networks declared at the top level.
    expect(validateResolvedCompose(net({ shared: {} }, ["other"]), opts).errors)
      .toHaveLength(1);
    // Exactly what `docker compose -p egg-demo config` emits for a plain network.
    expect(validateResolvedCompose(net({ shared: { name: "egg-demo_shared", driver: "bridge" } }, { shared: null }), opts).errors)
      .toEqual([]);
  });

  it("refuses volumes_from and bind-style long mounts", () => {
    const withFrom = { services: { web: { image: "img", volumes_from: ["db"] }, db: { image: "img" } }, volumes: {} };
    expect(validateResolvedCompose(withFrom, opts).errors).toHaveLength(1);
    const bind = resolved({ data: { name: "egg-demo_data" } }, [{ type: "bind", source: "/etc", target: "/etc" }]);
    expect(validateResolvedCompose(bind, opts).errors)
      .toHaveLength(1);
  });
});

describe("Dockerfile build flags", () => {
  it("emits the target stage and build-arg names, sorted and deduplicated, never a value", () => {
    expect(
      dockerfileBuildFlags({ targetStage: "builder", buildArgNames: ["Z_TOKEN", "APP_ENV", "APP_ENV", "1bad"] })
    ).toEqual(["--target", "builder", "--build-arg", "APP_ENV", "--build-arg", "Z_TOKEN"]);
  });

  it("emits nothing for empty or unusable settings", () => {
    expect(dockerfileBuildFlags({})).toEqual([]);
    expect(dockerfileBuildFlags({ targetStage: null, buildArgNames: [] })).toEqual([]);
    expect(dockerfileBuildFlags({ targetStage: "-weird stage", buildArgNames: null })).toEqual([]);
  });
});

describe("buildArgNames", () => {
  it("reads the sealed build-arguments blob and sorts the keys", () => {
    const blob = JSON.stringify({ Z_TOKEN: "sealed", APP_ENV: "sealed", "1bad": "sealed" });
    expect(buildArgNames(blob)).toEqual(["APP_ENV", "Z_TOKEN"]);
  });

  it("yields no names for junk or an empty store", () => {
    expect(buildArgNames("not json")).toEqual([]);
    expect(buildArgNames('""')).toEqual([]);
    expect(buildArgNames("{}")).toEqual([]);
    expect(buildArgNames(null)).toEqual([]);
    expect(buildArgNames(["APP_ENV"])).toEqual([]);
  });
});
