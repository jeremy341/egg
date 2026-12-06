import { describe, expect, it } from "vitest";
import {
  accountArchiveSize,
  buildTarArgs,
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

  it("accepts exactly 64 MiB and flags a larger source before tarring", () => {
    expect(MAX_ARCHIVE_BYTES).toBe(64 * 1024 * 1024);
    expect(accountArchiveSize([32 * 1024 * 1024, 32 * 1024 * 1024])).toEqual({
      bytes: MAX_ARCHIVE_BYTES,
      exceedsLimit: false,
    });
    expect(accountArchiveSize([MAX_ARCHIVE_BYTES, 1])).toEqual({
      bytes: MAX_ARCHIVE_BYTES + 1,
      exceedsLimit: true,
    });
  });

  it("builds tar arguments with built-in and .eggignore exclusions", () => {
    expect(buildTarArgs(["*.log", "private", "# comment", " "])).toEqual([
      "-czf",
      "-",
      "--exclude=.git",
      "--exclude=node_modules",
      "--exclude=*.log",
      "--exclude=private",
      ".",
    ]);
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
