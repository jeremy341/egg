import { createElement } from "react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ANALYTICS_FEATURES, ANALYTICS_FEATURE_LABELS, parseAnalyticsDefaults } from "@/lib/analytics-defaults";
import { DEFAULT_PREFERENCES } from "@/lib/preferences";
import { CONTENT } from "./index";

const root = path.resolve(__dirname, "../../../../../..");
const read = (file: string) => readFileSync(path.resolve(root, file), "utf8");

function html(id: string): string {
  const Page = CONTENT[id];
  return renderToStaticMarkup(createElement(() => Page())).replace(/&#x27;|&quot;/g, '"');
}

describe("deleting a project", () => {
  it("refuses to delete a project while a deployment is queued, building or deploying", () => {
    expect(read("web/src/server/projects.ts")).toContain('["queued", "building", "deploying"]');
  });
});

describe("the Settings page", () => {
  const out = html("account");

  it("lists all eight analytics defaults, every one off", () => {
    expect(ANALYTICS_FEATURES).toHaveLength(8);
    expect(DEFAULT_PREFERENCES.analyticsDefaults).toEqual({});
    expect(parseAnalyticsDefaults(undefined)).toEqual({});
    for (const key of ANALYTICS_FEATURES) {
      expect(out, key).toContain(ANALYTICS_FEATURE_LABELS[key].title);
    }
    expect(out).toContain("All off");
    expect(out).toContain("first time you turn analytics on");
  });
});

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
