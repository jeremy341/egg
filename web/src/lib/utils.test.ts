import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "cn/build";
import { describe, expect, it } from "vitest";
import { cn } from "./utils";

describe("cn", () => {
  it("keeps a type-scale size next to a text colour", () => {
    expect(cn("text-title-1", "text-muted-foreground")).toBe("text-title-1 text-muted-foreground");
    expect(cn("text-title-1", "text-label")).toBe("text-label");
  });

  it("has tables built from the current cn.config.mjs and cn version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cn-tables-"));
    try {
      const { source } = await build({
        config: resolve(__dirname, "cn.config.mjs"),
        out: join(dir, "cn-tables.ts"),
        full: true,
        css: false,
      });
      const committed = readFileSync(resolve(__dirname, "cn-tables.ts"), "utf8");
      expect(committed.replace(/\r\n/g, "\n")).toBe(source);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
