import { describe, expect, it } from "vitest";
import {
  aggregateProjectUsage,
  analyzeProjectUsage,
  percentile,
  recommendUsage,
  type ProjectUsageInput,
  type ProjectUsageSample,
  type ServerUsageSample,
  type UsageWindow,
} from "./usage-advisor";

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 3, 12);

function makeInput(options: {
  window?: UsageWindow;
  projectSamples?: ProjectUsageSample[];
  serverSamples?: ServerUsageSample[];
  serviceMemoryMb?: number;
  hostCpuPercent?: number;
  hostMemoryPercent?: number;
  hostMemoryTotalMb?: number;
  alertCpuPercent?: number;
  alertMemoryPercent?: number;
  diskValues?: number[];
} = {}): ProjectUsageInput {
  const count = 25;
  const projectSamples = options.projectSamples ?? Array.from({ length: count }, (_, index) => ({
    at: NOW - (count - index - 1) * HOUR,
    cpuPercent: 10,
    memMb: options.serviceMemoryMb ?? 100,
    restarts: 0,
  }));
  const totalMb = options.hostMemoryTotalMb ?? 1_000;
  const serverSamples = options.serverSamples ?? Array.from({ length: count }, (_, index) => ({
    at: NOW - (count - index - 1) * HOUR,
    cpuLoad: ((options.hostCpuPercent ?? 10) / 100),
    cpus: 1,
    memUsedMb: totalMb * ((options.hostMemoryPercent ?? 70) / 100),
    memTotalMb: totalMb,
    diskUsedMb: options.diskValues?.[index] ?? 4_000,
    diskTotalMb: 10_000,
  }));
  return {
    projectId: "project-1",
    projectSlug: "app",
    serverId: "server-1",
    window: options.window ?? "24h",
    now: NOW,
    alertThresholds: {
      cpuPercent: options.alertCpuPercent ?? 90,
      memoryPercent: options.alertMemoryPercent ?? 90,
      diskPercent: 90,
    },
    projectSamples,
    serverSamples,
  };
}

describe("usage advisor aggregation", () => {
  it("calculates mean and linearly interpolated p95 values", () => {
    const result = aggregateProjectUsage(makeInput({
      projectSamples: [1, 2, 3, 4, 5].map((cpuPercent, index) => ({
        at: NOW - (4 - index) * HOUR,
        cpuPercent,
        memMb: cpuPercent * 10,
        restarts: 0,
      })),
      serverSamples: [],
    }));

    expect(result.cpu).toEqual({ mean: 3, p95: 4.8, sampleCount: 5 });
    expect(result.memory).toEqual({ mean: 30, p95: 48, sampleCount: 5, unit: "MB" });
    expect(percentile([], 0.95)).toBeNull();
  });

  it("includes the window start and current time, and excludes older and future samples", () => {
    const result = aggregateProjectUsage(makeInput({
      projectSamples: [
        { at: NOW - 24 * HOUR - 1, cpuPercent: 1, memMb: 10, restarts: 0 },
        { at: NOW - 24 * HOUR, cpuPercent: 10, memMb: 100, restarts: 0 },
        { at: NOW, cpuPercent: 20, memMb: 200, restarts: 0 },
        { at: NOW + 1, cpuPercent: 99, memMb: 990, restarts: 1 },
      ],
      serverSamples: [],
    }));

    expect(result.cpu).toEqual({ mean: 15, p95: 19.5, sampleCount: 2 });
    expect(result.memory.sampleCount).toBe(2);
    expect(result.restartCount).toBe(0);
  });

  it("returns null statistics and no recommendations for empty series", () => {
    const result = analyzeProjectUsage(makeInput({ projectSamples: [], serverSamples: [] }));

    expect(result.usage.cpu).toEqual({ mean: null, p95: null, sampleCount: 0 });
    expect(result.usage.memory).toEqual({ mean: null, p95: null, sampleCount: 0, unit: "MB" });
    expect(result.usage.restartCount).toBeNull();
    expect(result.usage.server.disk.growth).toBeNull();
    expect(result.recommendations).toEqual([]);
  });

  it("reports when a 30d request exceeds retained sample history", () => {
    const result = aggregateProjectUsage(makeInput({ window: "30d", projectSamples: [], serverSamples: [] }));

    expect(result.windowHours).toBe(30 * 24);
    expect(result.dataCoverage).toMatchObject({
      retentionLimitHours: 7 * 24,
      effectiveWindowHours: 7 * 24,
      retentionLimited: true,
    });
  });
});

describe("usage advisor rules", () => {
  it("flags CPU alert threshold headroom only with low p95 and stable coverage", () => {
    const input = makeInput({ hostCpuPercent: 10, hostMemoryPercent: 70 });
    expect(recommendUsage(aggregateProjectUsage(input)).map((item) => item.ruleId))
      .toContain("cpu-alert-threshold-headroom");

    const highCpu = aggregateProjectUsage(makeInput({ hostCpuPercent: 60, hostMemoryPercent: 70 }));
    expect(recommendUsage(highCpu).map((item) => item.ruleId))
      .not.toContain("cpu-alert-threshold-headroom");

    const restartedSamples = input.projectSamples.map((sample, index) => ({
      ...sample,
      restarts: index === input.projectSamples.length - 1 ? 1 : 0,
    }));
    const restarted = aggregateProjectUsage({ ...input, projectSamples: restartedSamples });
    expect(recommendUsage(restarted).map((item) => item.ruleId))
      .not.toContain("cpu-alert-threshold-headroom");
  });

  it("flags memory alert threshold headroom when the shared host p95 is far below the configured threshold", () => {
    const result = aggregateProjectUsage(makeInput({ hostCpuPercent: 60, hostMemoryPercent: 20 }));
    const recommendation = recommendUsage(result).find((item) => item.ruleId === "memory-alert-threshold-headroom");

    expect(recommendation?.evidence).toMatchObject({
      hostMemoryP95Percent: 20,
      configuredAlertThresholdPercent: 90,
      minimumSamples: 12,
    });
    const highMemory = aggregateProjectUsage(makeInput({ hostCpuPercent: 60, hostMemoryPercent: 60 }));
    expect(recommendUsage(highMemory).map((item) => item.ruleId))
      .not.toContain("memory-alert-threshold-headroom");
  });

  it("flags service memory near measured host capacity, but not below the rule threshold", () => {
    const high = aggregateProjectUsage(makeInput({
      serviceMemoryMb: 900,
      hostCpuPercent: 60,
      hostMemoryPercent: 95,
      alertMemoryPercent: 99,
    }));
    const recommendation = recommendUsage(high).find((item) => item.ruleId === "service-memory-near-host-capacity");
    expect(recommendation?.evidence).toMatchObject({
      serviceMemoryP95Mb: 900,
      minimumMeasuredServerMemoryTotalMb: 1_000,
      proximityThresholdRatio: 0.85,
    });

    const below = aggregateProjectUsage(makeInput({
      serviceMemoryMb: 800,
      hostCpuPercent: 60,
      hostMemoryPercent: 95,
      alertMemoryPercent: 99,
    }));
    expect(recommendUsage(below).map((item) => item.ruleId))
      .not.toContain("service-memory-near-host-capacity");
  });

  it("advises on monotonic shared-server disk growth and ignores a fluctuating series", () => {
    const growth = Array.from({ length: 25 }, (_, index) => 4_000 + index * 10);
    const increasing = aggregateProjectUsage(makeInput({ diskValues: growth }));
    const recommendation = recommendUsage(increasing).find((item) => item.ruleId === "shared-disk-growth-positive");
    expect(recommendation?.evidence).toMatchObject({
      startUsedMb: 4_000,
      endUsedMb: 4_240,
      changeMb: 240,
      diskSampleCount: 25,
    });

    const fluctuating = [...growth];
    fluctuating[12] = 3_900;
    const notSteady = aggregateProjectUsage(makeInput({ diskValues: fluctuating }));
    expect(recommendUsage(notSteady).map((item) => item.ruleId))
      .not.toContain("shared-disk-growth-positive");
  });
});
