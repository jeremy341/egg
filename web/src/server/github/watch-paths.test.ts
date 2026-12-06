import { describe, expect, it } from "vitest";
import {
  anyPathWatched,
  changedPathsFromPush,
  parseWatchPaths,
  watchPathMatches,
  watchPathsOf,
} from "./watch-paths";

const push = (commits: [added: string[], removed: string[], modified: string[]][]) =>
  commits.map(([added, removed, modified]) => ({ added, removed, modified }));

describe("changedPathsFromPush", () => {
  it("collects every touched path, deduplicated and normalized", () => {
    expect(
      changedPathsFromPush(push([
        [["a.ts", "b.ts"], ["old.ts"], []],
        [["src\\x.ts"], [], ["a.ts"]],
      ]))
    ).toEqual(["a.ts", "b.ts", "old.ts", "src/x.ts"]);
  });

  it("is null when the payload does not say what changed", () => {
    expect(changedPathsFromPush(undefined)).toBeNull();
    expect(changedPathsFromPush([])).toBeNull();
    expect(changedPathsFromPush([{ sha: "abc" }])).toEqual([]);
    expect(changedPathsFromPush("junk")).toBeNull();
  });
});

describe("watchPathMatches", () => {
  it("matches * within one segment", () => {
    expect(watchPathMatches("*.ts", "app.ts")).toBe(true);
    expect(watchPathMatches("*.ts", "src/app.ts")).toBe(false);
    expect(watchPathMatches("src/*.ts", "src/app.ts")).toBe(true);
    expect(watchPathMatches("src/*.ts", "src/a/app.ts")).toBe(false);
  });

  it("matches ** across segments, and never the directory itself", () => {
    expect(watchPathMatches("src/**", "src/app.ts")).toBe(true);
    expect(watchPathMatches("src/**", "src/a/b/app.ts")).toBe(true);
    expect(watchPathMatches("src/**", "src")).toBe(false);
    expect(watchPathMatches("**/*.md", "README.md")).toBe(true);
    expect(watchPathMatches("**/*.md", "docs/a/README.md")).toBe(true);
    expect(watchPathMatches("**/Dockerfile", "api/Dockerfile")).toBe(true);
  });

  it("matches ? as one character and is otherwise literal", () => {
    expect(watchPathMatches("app-?.ts", "app-1.ts")).toBe(true);
    expect(watchPathMatches("app-?.ts", "app-12.ts")).toBe(false);
    expect(watchPathMatches("a.b", "axb")).toBe(false);
    expect(watchPathMatches("a+b.ts", "a+b.ts")).toBe(true);
  });

  it("is case sensitive and normalizes ./ and trailing slashes", () => {
    expect(watchPathMatches("App.ts", "app.ts")).toBe(false);
    expect(watchPathMatches("./src/**", "src/app.ts")).toBe(true);
    expect(watchPathMatches("src/", "src")).toBe(true);
    expect(watchPathMatches("src/", "src/app.ts")).toBe(false);
  });
});

describe("anyPathWatched", () => {
  it("passes when any touched path matches the include gate", () => {
    const rules = watchPathsOf({ watchPathsInclude: JSON.stringify(["src/**"]) });
    expect(rules).toEqual({ include: ["src/**"], exclude: [] });
    expect(anyPathWatched(rules!, ["README.md", "src/app.ts"])).toBe(true);
    expect(anyPathWatched(rules!, ["README.md"])).toBe(false);
  });

  it("lets excludes win over the include gate", () => {
    const rules = watchPathsOf({ watchPathsInclude: '["**"]', watchPathsExclude: '["docs/**"]' });
    expect(anyPathWatched(rules!, ["docs/a.md"])).toBe(false);
    expect(anyPathWatched(rules!, ["docs/a.md", "src/app.ts"])).toBe(true);
  });

  it("matches everything when there is no include gate, only excludes", () => {
    const rules = watchPathsOf({ watchPathsExclude: '["*.md"]' });
    expect(anyPathWatched(rules!, ["src/app.ts"])).toBe(true);
    expect(anyPathWatched(rules!, ["README.md"])).toBe(false);
  });
});

describe("parseWatchPaths", () => {
  it("reads a JSON string, dropping junk entries", () => {
    expect(parseWatchPaths('["src/**", 5, "", null, "src/**", "docs/*.md"]')).toEqual(["src/**", "docs/*.md"]);
    expect(parseWatchPaths("[]")).toEqual([]);
    expect(parseWatchPaths("")).toEqual([]);
    expect(parseWatchPaths("not json")).toEqual([]);
    expect(parseWatchPaths(null)).toEqual([]);
    expect(parseWatchPaths(["a/**", "b/**"])).toEqual(["a/**", "b/**"]);
  });
});

describe("watchPathsOf", () => {
  it("is null when the project has no rules at all", () => {
    expect(watchPathsOf({})).toBeNull();
    expect(watchPathsOf({ watchPathsInclude: "[]" })).toBeNull();
    expect(watchPathsOf({ watchPathsInclude: null, watchPathsExclude: null })).toBeNull();
  });

  it("carries rules even when only one side is set", () => {
    expect(watchPathsOf({ watchPathsExclude: '["**.log"]' })).toEqual({ include: [], exclude: ["**.log"] });
  });
});
