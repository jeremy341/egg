import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../../../../../..");
const read = (file: string) => readFileSync(path.resolve(root, file), "utf8");

describe("the GitHub App manifest", () => {
  it("asks GitHub for read-only contents and metadata", () => {
    const script = read("web/scripts/create-github-app.mjs");
    expect(script).toContain('contents: "read"');
    expect(script).toContain('metadata: "read"');
  });
});

describe("the build workflow", () => {
  it("never runs on pull requests, where a fork could reach the build secrets", () => {
    expect(read("web/src/server/builds/workflow.ts")).not.toContain("pull_request:");
  });
});

describe("self-hosting", () => {
  it("mounts no Docker socket into any compose service", () => {
    expect(read("compose.yaml")).not.toMatch(/^\s+- .*docker\.sock/m);
  });
});
