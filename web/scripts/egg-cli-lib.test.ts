import { describe, expect, it } from "vitest";
import {
  accountArchiveSize,
  diffLogLines,
  isIgnoredPath,
  MAX_ARCHIVE_BYTES,
  parseEggignore,
} from "../egg-cli-lib.mjs";

describe("egg CLI helpers", () => {
  it("excludes .git and node_modules and matches wildcard patterns", () => {
    const patterns = parseEggignore("# build outputs\n\n*.log\ncache\n");

    expect(isIgnoredPath(".git/config", patterns)).toBe(true);
    expect(isIgnoredPath("packages/app/node_modules/module/index.js", patterns)).toBe(true);
    expect(isIgnoredPath("logs/error.log", patterns)).toBe(true);
    expect(isIgnoredPath("packages/app/cache/data.json", patterns)).toBe(true);
    expect(isIgnoredPath("packages/app/src/index.js", patterns)).toBe(false);
  });

  it("reads .eggignore patterns while skipping blank lines and comments", () => {
    expect(parseEggignore("\n # temporary files\n  private  \n*.tmp\n# done\n")).toEqual([
      "private",
      "*.tmp",
    ]);
    expect(isIgnoredPath("src/private/key.txt", ["private", "*.tmp"])).toBe(true);
  });

  it("accepts exactly the archive limit and flags a larger source before tarring", () => {
    expect(accountArchiveSize([32 * 1024 * 1024, 32 * 1024 * 1024])).toEqual({
      bytes: MAX_ARCHIVE_BYTES,
      exceedsLimit: false,
    });
    expect(accountArchiveSize([MAX_ARCHIVE_BYTES, 1])).toEqual({
      bytes: MAX_ARCHIVE_BYTES + 1,
      exceedsLimit: true,
    });
  });

  it("leaves out .env files by default but keeps example ones", () => {
    for (const path of [".env", ".env.local", "apps/api/.env.production", ".ENV"]) {
      expect(isIgnoredPath(path), path).toBe(true);
    }
    for (const path of [".env.example", ".env.local.example", ".env.sample", ".env.template", "src/env.js", ".envoy"]) {
      expect(isIgnoredPath(path), path).toBe(false);
    }
  });

  it("limits a leading slash to the top folder and matches other patterns at any depth", () => {
    expect(isIgnoredPath("dist/a.js", ["/dist"])).toBe(true);
    expect(isIgnoredPath("apps/web/dist/a.js", ["/dist"])).toBe(false);
    expect(isIgnoredPath("apps/web/dist/a.js", ["dist/"])).toBe(true);
    expect(isIgnoredPath("apps/web/config/local.json", ["config/local.json"])).toBe(true);
    expect(isIgnoredPath("secrets", ["**/secrets"])).toBe(true);
    expect(isIgnoredPath("a/b/c.pem", ["a/**/c.pem"])).toBe(true);
    expect(isIgnoredPath("a/c.pem", ["a/**/c.pem"])).toBe(true);
    expect(isIgnoredPath("config/prod/db.json", ["config/*.json"])).toBe(true);
    expect(isIgnoredPath("key1.pem", ["key?.pem", "nothing"])).toBe(true);
    // A star in a plain name stays inside one file or folder name, so it cannot swallow source folders.
    expect(isIgnoredPath("tests/conftest.py", ["test*.py"])).toBe(false);
    expect(isIgnoredPath("build/index.js", ["build*.js"])).toBe(false);
    expect(isIgnoredPath("Secrets/db.txt", ["secrets/"])).toBe(process.platform === "win32" || process.platform === "darwin");
    expect(isIgnoredPath("key10.pem", ["key?.pem", "key[!0-9]*"])).toBe(false);
    expect(isIgnoredPath("token7.txt", ["token[0-9].txt"])).toBe(true);
    expect(isIgnoredPath("src/index.js", ["index", "rc", "/", "#src"])).toBe(false);
  });

  it("returns only lines after the overlap with the previous poll", () => {
    expect(diffLogLines(["old", "one", "two"], ["one", "two", "three", "four"])).toEqual([
      "three",
      "four",
    ]);
    expect(diffLogLines(["same", "same"], ["same", "same", "same"])).toEqual(["same"]);
    expect(diffLogLines([], ["first", "second"])).toEqual(["first", "second"]);
  });
});
