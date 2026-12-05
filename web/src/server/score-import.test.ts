import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validateComposeSpec } from "@/server/deploy/docker-target";
import { ScoreImportError, translateScoreYaml } from "@/server/score-import";

const fixture = (name: string) => readFileSync(new URL(`./test/fixtures/score/${name}`, import.meta.url), "utf8");

function errors(source: string): string[] {
  try {
    translateScoreYaml(source);
  } catch (error) {
    if (error instanceof ScoreImportError) return [...error.errors];
    throw error;
  }
  throw new Error("Expected Score import to be rejected");
}

describe("Score to Egg Compose import", () => {
  it("maps the standard Score fields to one Egg project service", () => {
    const result = translateScoreYaml(fixture("score-standard.yaml"));

    expect(result.settings).toEqual({
      name: "web-app",
      primaryService: "web",
      primaryPort: 8080,
      listenPort: 8080,
      workloadKind: "web",
      env: { LOG_LEVEL: "info", FEATURE_FLAG: "true" },
    });
    expect(result.compose.services.web).toEqual({
      image: "ghcr.io/example/web:1.2.3",
      expose: [8080],
    });
    expect(result.composeYaml).toContain('image: "ghcr.io/example/web:1.2.3"');
    expect(result.composeYaml).not.toContain("LOG_LEVEL");
    expect(validateComposeSpec(result.compose)).toEqual([]);
  });

  it("maps named container lists, auxiliary ports, command, args, and matching frontend ports", () => {
    const result = translateScoreYaml(fixture("score-multi-container.yaml"));

    expect(result.settings).toMatchObject({
      primaryService: "api",
      primaryPort: 3001,
      listenPort: 3000,
      workloadKind: "web",
    });
    expect(result.compose.services.api.expose).toEqual([3001]);
    expect(result.compose.services.worker).toEqual({
      image: "redis:7.4",
      expose: [9090],
      entrypoint: ["node", "--no-warnings"],
      command: ["worker.js"],
    });
    expect(result.composeYaml).toContain("expose:");
    expect(validateComposeSpec(result.compose)).toEqual([]);
  });

  it("imports literal env aliases and accepts an Egg worker with no public port", () => {
    const result = translateScoreYaml(`
apiVersion: score.dev/v1b1
metadata:
  name: queue
containers:
  worker:
    image: example/queue:1
    env: { QUEUE_NAME: "mail" }
`);

    expect(result.settings).toMatchObject({
      primaryService: "worker",
      primaryPort: null,
      listenPort: null,
      workloadKind: "worker",
      env: { QUEUE_NAME: "mail" },
    });
    expect(result.compose.services.worker).toEqual({ image: "example/queue:1" });
    expect(validateComposeSpec(result.compose)).toEqual([]);
  });

  it("rejects Score database resources and their references with field paths", () => {
    const failures = errors(fixture("score-database.yaml"));
    expect(failures).toEqual(expect.arrayContaining([
      expect.stringContaining("containers.web.variables.DATABASE_URL"),
      expect.stringContaining("resources.db"),
    ]));
  });

  it("rejects domain and replica annotations with the annotation paths", () => {
    const failures = errors(fixture("score-domain-replicas.yaml"));
    expect(failures).toEqual(expect.arrayContaining([
      expect.stringContaining('metadata.annotations["example.org/domain"]'),
      expect.stringContaining('metadata.annotations["example.org/replicas"]'),
    ]));
  });

  it("rejects frontend hosts and routes while allowing a port-only frontend", () => {
    const failures = errors(fixture("score-frontend-routes.yaml"));
    expect(failures).toEqual(expect.arrayContaining([
      expect.stringContaining("frontend.hosts[0]"),
      expect.stringContaining("frontend.routes[0]"),
    ]));
  });

  it.each([
    ["unsupported Score version", "apiVersion: score.dev/v1\n", "apiVersion"],
    ["unsupported kind", "apiVersion: score.dev/v1b1\nkind: Database\n", "kind"],
    ["missing metadata name", "apiVersion: score.dev/v1b1\nmetadata: {}\ncontainers:\n  web:\n    image: nginx:1\n", "metadata.name"],
    ["missing containers", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\n", "containers"],
    ["invalid service name", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\ncontainers:\n  bad/name:\n    image: nginx:1\n", "containers[\"bad/name\"]"],
    ["invalid Score name", "apiVersion: score.dev/v1b1\nmetadata:\n  name: Invalid Name\ncontainers:\n  web:\n    image: nginx:1\n", "metadata.name"],
    ["source-built images", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\ncontainers:\n  web:\n    image: .\n", "containers.web.image"],
    ["invalid image reference", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\ncontainers:\n  web:\n    image: https://example.com/image\n", "containers.web.image"],
    ["Egg-reserved env key", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\ncontainers:\n  web:\n    image: nginx:1\n    variables:\n      PORT: 9\n", "containers.web.variables.PORT"],
    ["invalid env name", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\ncontainers:\n  web:\n    image: nginx:1\n    env:\n      1BAD: value\n", 'containers.web.env["1BAD"]'],
    ["unresolved env interpolation", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\ncontainers:\n  web:\n    image: nginx:1\n    env:\n      TOKEN: ${OTHER_VALUE}\n", "containers.web.env.TOKEN"],
    ["auxiliary environment", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\ncontainers:\n  web:\n    image: nginx:1\n  worker:\n    image: redis:7\n    env:\n      MODE: fast\n", "containers.worker.env"],
    ["primary command override", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\ncontainers:\n  web:\n    image: nginx:1\n    command: [node]\n", "containers.web.command"],
    ["primary args override", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\ncontainers:\n  web:\n    image: nginx:1\n    args: [server.js]\n", "containers.web.args"],
    ["multiple primary ports", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\ncontainers:\n  web:\n    image: nginx:1\n    ports: [80, 443]\n", "containers.web.ports"],
    ["container port remapping", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\ncontainers:\n  web:\n    image: nginx:1\n    ports: [{ port: 80, targetPort: 8080 }]\n", "containers.web.ports[0].targetPort"],
    ["multiple service ports", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\ncontainers:\n  web:\n    image: nginx:1\nservice:\n  ports:\n    http:\n      port: 80\n    https:\n      port: 443\n", "service.ports"],
    ["UDP service port", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\ncontainers:\n  web:\n    image: nginx:1\nservice:\n  ports:\n    udp:\n      port: 53\n      protocol: UDP\n", "service.ports.udp.protocol"],
    ["service and container target mismatch", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\ncontainers:\n  web:\n    image: nginx:1\n    ports: [3001]\nservice:\n  ports:\n    http:\n      port: 3000\n      targetPort: 3000\n", "containers.web.ports[0]"],
    ["conflicting frontend port", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\ncontainers:\n  web:\n    image: nginx:1\n    ports: [8080]\nfrontend:\n  ports: [9090]\n", "frontend.ports[0]"],
    ["unsupported container field", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\ncontainers:\n  web:\n    image: nginx:1\n    build: .\n", "containers.web.build"],
    ["unsupported top-level field", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\ncontainers:\n  web:\n    image: nginx:1\nreplicas: 2\n", "$.replicas"],
  ])("rejects %s and names the offending field", (_label, source, fieldPath) => {
    expect(errors(source)).toEqual(expect.arrayContaining([expect.stringContaining(fieldPath)]));
  });

  it.each([
    ["duplicate mapping keys", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\n  name: duplicate\n"],
    ["anchors", "apiVersion: score.dev/v1b1\nmetadata: &meta\n  name: web\n"],
    ["aliases", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\nalias: *meta\n"],
    ["merge keys", "apiVersion: score.dev/v1b1\nmetadata:\n  name: web\n  <<: {name: other}\n"],
    ["multiple YAML documents", "---\napiVersion: score.dev/v1b1\n---\n"],
    ["tabs", "apiVersion: score.dev/v1b1\nmetadata:\n\tname: web\n"],
    ["malformed flow values", "apiVersion: [score.dev/v1b1\n"],
  ])("rejects unsafe or malformed YAML: %s", (_label, source) => {
    expect(errors(source).join(" ")).toMatch(/\$|apiVersion|metadata/);
  });

  it("rejects port values outside the valid range", () => {
    const failures = errors(`
apiVersion: score.dev/v1b1
metadata:
  name: web
containers:
  web:
    image: nginx:1
service:
  ports:
    http:
      port: 70000
`);
    expect(failures.join(" ")).toContain("service.ports.http.port");
  });

  it.each([80, 20_000])("rejects port %i because Egg reserves that container port range", (port) => {
    const failures = errors(`
apiVersion: score.dev/v1b1
metadata:
  name: web
containers:
  web:
    image: nginx:1
service:
  ports:
    http:
      port: ${port}
`);
    expect(failures.join(" ")).toContain("service.ports");
  });

  it("rejects oversized Score content", () => {
    expect(errors("#".repeat(65 * 1024)).join(" ")).toContain("Score content is larger than");
  });
});
