import { describe, expect, it } from "vitest";
import { dockerUpdateLimitsCommand, unitFile } from "@/server/deploy/remote";

const baseUnit = {
  slug: "sample-app",
  description: "Sample app",
  workDir: "/srv/egg/sample-app/current",
  envFile: "/srv/egg/sample-app/shared/.env",
  port: 3000,
  startCommand: "npm start",
};

describe("runtime resource limit commands", () => {
  it("renders native service CPU and memory ceilings next to OOMScoreAdjust", () => {
    const generated = unitFile({ ...baseUnit, cpuCores: 1.25, memoryLimitMb: 512 });
    expect(generated).toMatch(/OOMScoreAdjust=-?\d+\nCPUQuota=125%\nMemoryMax=512M\nMemorySwapMax=0\n/);
  });

  it("uses a minimum CPU quota and ignores unset or invalid ceilings", () => {
    const lowQuota = unitFile({ ...baseUnit, cpuCores: 0.01 });
    expect(lowQuota).toContain("CPUQuota=10%\n");

    const noLimits = unitFile({ ...baseUnit, cpuCores: Number.POSITIVE_INFINITY, memoryLimitMb: 0 });
    expect(noLimits).not.toContain("CPUQuota=");
    expect(noLimits).not.toContain("MemoryMax=");
    expect(noLimits).not.toContain("MemorySwapMax=");
  });

  it("updates only finite positive Docker limits and always disables Docker restarts", () => {
    expect(dockerUpdateLimitsCommand({
      container: "egg-sample-app",
      memoryMb: 512,
      cpus: 1.25,
      pidsLimit: 128,
    })).toBe("docker update --restart=no --memory=512m --cpus=1.25 --pids-limit=128 egg-sample-app");

    expect(dockerUpdateLimitsCommand({
      container: "egg-sample-app",
      memoryMb: Number.NaN,
      cpus: 0,
      pidsLimit: Number.POSITIVE_INFINITY,
    })).toBe("docker update --restart=no egg-sample-app");
  });

  it("rejects unsafe Docker container names", () => {
    expect(() => dockerUpdateLimitsCommand({ container: "egg-sample-app; id" })).toThrow("The container name is not valid.");
  });
});
