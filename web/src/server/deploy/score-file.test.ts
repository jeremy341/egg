import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scoreFileProblems, scoreFileProblemsInCheckout, type ScoreManagedProject } from "@/server/deploy/score-file";
import { translateScoreYaml } from "@/server/score-import";

const fixture = (name: string) => readFileSync(new URL(`../test/fixtures/score/${name}`, import.meta.url), "utf8");
const SECRET = "s3cr3t-value-123";

/** The stored facts a project created from the standard fixture has. */
function projectFor(source: string): ScoreManagedProject & { envKeys: Set<string> } {
  const settings = translateScoreYaml(source).settings;
  return {
    composeService: settings.primaryService,
    containerPort: settings.primaryPort,
    port: settings.listenPort ?? 3000,
    workloadKind: settings.workloadKind,
    envKeys: new Set(Object.keys(settings.env)),
  };
}

describe("score.yaml on deploy", () => {
  const standard = fixture("score-standard.yaml");

  it("accepts a file that still describes the project", () => {
    const { envKeys, ...project } = projectFor(standard);
    expect(scoreFileProblems(standard, project, envKeys)).toEqual([]);
  });

  it("refuses a file that moves the container port or renames the service, and names the facts only", () => {
    const { envKeys, ...project } = projectFor(standard);
    const moved = standard.replace("port: 8080", "port: 9090").replace("  web:\n", "  api:\n");
    const problems = scoreFileProblems(moved, project, envKeys);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join(" ")).toMatch(/service "api"/);
    expect(problems.join(" ")).toMatch(/public port to 9090/);
  });

  it("refuses a declared variable that is not set for this deployment, without its value", () => {
    const { envKeys, ...project } = projectFor(standard);
    const added = standard.replace("FEATURE_FLAG: \"true\"", `FEATURE_FLAG: "true"\n      NEW_TOKEN: "${SECRET}"`);
    const problems = scoreFileProblems(added, project, envKeys);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/NEW_TOKEN/);
    expect(problems.join(" ")).not.toContain(SECRET);
  });

  it("an invalid file fails with translator messages that never echo a value", () => {
    const { envKeys, ...project } = projectFor(standard);
    const invalid = standard
      .replace("apiVersion: score.dev/v1b1", "apiVersion: score.dev/v9")
      .replace("LOG_LEVEL: info", `LOG_LEVEL: "${SECRET}"\n      UNSUPPORTED: "\${resources.db.password}"`);
    const problems = scoreFileProblems(invalid, project, envKeys);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.every((problem) => problem.startsWith("score.yaml"))).toBe(true);
    expect(problems.join(" ")).not.toContain(SECRET);
  });
});

describe("score.yaml in a checkout", () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "egg-score-"));
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("reads the file from the project's root folder, and fails when it is missing or too large", async () => {
    const standard = fixture("score-standard.yaml");
    const { envKeys, ...project } = projectFor(standard);
    const src = path.join(root, "present", "src");
    await mkdir(path.join(src, "app"), { recursive: true });
    await writeFile(path.join(src, "app", "score.yaml"), standard);
    expect(await scoreFileProblemsInCheckout(src, "app", project, envKeys)).toEqual([]);

    const missing = await scoreFileProblemsInCheckout(src, ".", project, envKeys);
    expect(missing).toEqual(["score.yaml is missing from the repository root at the deployed commit."]);

    await writeFile(path.join(src, "app", "score.yaml"), "x".repeat(65 * 1024));
    const large = await scoreFileProblemsInCheckout(src, "app", project, envKeys);
    expect(large).toEqual(["score.yaml is larger than 64 KB."]);
  });
});
