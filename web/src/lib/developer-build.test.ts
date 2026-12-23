import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SCOPES } from "@/server/api-tokens";
import { BUILD_RESOURCES, meExample, repoLink, sdkExample } from "@/lib/developer";

const repoRoot = resolve(__dirname, "../../..");

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}

describe("Build with it", () => {
  it("lists only things that exist in the repository", () => {
    for (const r of BUILD_RESOURCES) expect(existsSync(join(repoRoot, r.path)), r.path).toBe(true);
  });

  it("names only real permissions", () => {
    for (const r of BUILD_RESOURCES) {
      for (const s of r.scopes) expect((SCOPES as readonly string[]).includes(s), `${r.id} ${s}`).toBe(true);
    }
  });

  it("links files and folders to the repository", () => {
    expect(repoLink("examples/node/tail-logs.mjs")).toMatch(/\/blob\/main\/examples\/node\/tail-logs\.mjs$/);
    expect(repoLink("examples/mcp")).toMatch(/\/tree\/main\/examples\/mcp$/);
  });

  it("shows placeholder tokens only", () => {
    expect(meExample("https://x.test/")).toContain("egg_...");
    expect(sdkExample("https://x.test")).not.toMatch(/egg_[A-Za-z0-9]/);
  });
});

describe("the examples folder", () => {
  const files = filesUnder(join(repoRoot, "examples"));

  it("never contains a real-looking token", () => {
    for (const f of files) {
      expect(readFileSync(f, "utf8"), f).not.toMatch(/egg_[A-Za-z0-9_-]{8,}/);
      expect(readFileSync(f, "utf8"), f).not.toMatch(/ndh_[A-Za-z0-9_-]{8,}/);
    }
  });

  it("keeps the dashboard's token in memory only", () => {
    const html = readFileSync(join(repoRoot, "examples/dashboard/index.html"), "utf8");
    expect(html).not.toMatch(/localStorage|sessionStorage|document\.cookie|indexedDB|location\.(hash|search)|history\./);
    expect(html).toMatch(/Content-Security-Policy/);
    expect(html).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
  });
});
