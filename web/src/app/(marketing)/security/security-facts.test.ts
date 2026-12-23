import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { featuresPatch } from "@/server/analytics-config";
import { trustProxyEnabled } from "@/server/config";
import { isUniqueViolation } from "@/server/db/errors";
import { maskSecrets, secretNeedles } from "@/server/deploy/redact";
import { pickClientIp } from "@/server/rate-limit";
import { SECURITY_FACTS as F } from "./_components/facts";

const src = (file: string) => readFileSync(path.resolve(__dirname, "../../../..", file), "utf8");

describe("security claims the code keeps", () => {
  it("keeps page views for 30, 60 or 90 days, and stores no address or cookie", () => {
    // A project keeps page views for 30, 60 or 90 days, and 90 until it chooses.
    for (const days of F.analyticsKeepDays) expect(featuresPatch.safeParse({ retentionDays: days }).success).toBe(true);
    expect(featuresPatch.safeParse({ retentionDays: 45 }).success).toBe(false);
    // No cookie, and the page-view table has no address column to hold one.
    expect(src("src/server/analytics-script.ts")).not.toMatch(/document\.cookie\s*=/);
    expect(src("src/server/db/schema.ts")).not.toMatch(/ip: text\(/);
  });

  it("keeps the address setting off by default and ignores forwarded headers", () => {
    expect(trustProxyEnabled({})).toBe(false);
    expect(trustProxyEnabled({ TRUST_PROXY: "0" })).toBe(false);
    expect(trustProxyEnabled({ TRUST_PROXY: "1" })).toBe(true);
    expect(src(".env.example")).toMatch(/^TRUST_PROXY=0/m);
    const h = new Headers({ "x-forwarded-for": "1.2.3.4, 5.6.7.8" });
    expect(pickClientIp(h, false)).toBeNull();
    expect(pickClientIp(h, true)).toBe("5.6.7.8");
  });

  it("masks encoded and short secrets, and leaves one-character values alone", () => {
    const hidden = (value: string, text: string) => maskSecrets(text, secretNeedles([value]));
    expect(hidden("hunter22secret", `x ${Buffer.from("hunter22secret").toString("base64")} y`)).toBe("x *** y");
    expect(hidden("p@ss word!", `x ${encodeURIComponent("p@ss word!")} y`)).toBe("x *** y");
    expect(hidden("abc", "token abc end")).toBe("token *** end");
    expect(hidden("abc", "abcdef")).toBe("abcdef");
    expect(hidden("1", "CI=1")).toBe("CI=1");
  });

  it("stops two identical active deploys with unique indexes", () => {
    const sql = src("drizzle/0013_security_prefs.sql");
    for (const name of ["deployments_active_webhook_commit_idx", "deployments_active_hook_idx", "jobs_active_deployment_idx"]) {
      expect(sql).toContain(`CREATE UNIQUE INDEX \`${name}\``);
    }
    expect(isUniqueViolation(new Error("UNIQUE constraint failed: deployments.project_id"))).toBe(true);
    expect(isUniqueViolation(new Error("something else"))).toBe(false);
    expect(src("src/server/hooks.ts")).toContain('"busy"');
  });

  it("has a dependency audit script, and a CI workflow that runs it", () => {
    const pkg = JSON.parse(src("package.json")) as { scripts: Record<string, string> };
    expect(pkg.scripts["audit:prod"]).toBe("pnpm audit --prod --audit-level high");
    expect(existsSync(path.resolve(__dirname, "../../../../../.github/workflows/ci.yml"))).toBe(true);
    expect(readFileSync(path.resolve(__dirname, "../../../../../.github/workflows/ci.yml"), "utf8")).toContain("audit:prod");
  });

  it("gives the container build no GitHub token", () => {
    expect(src("src/server/deploy/container-build.ts")).not.toMatch(/token/i);
  });
});
