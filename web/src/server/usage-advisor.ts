export const USAGE_WINDOWS = {
  "24h": 24,
  "7d": 7 * 24,
  "30d": 30 * 24,
} as const;

export type UsageWindow = keyof typeof USAGE_WINDOWS;
export const USAGE_RETENTION_HOURS = 7 * 24;

export type ProjectUsageSample = {
  at: number;
  cpuPercent: number | null;
  memMb: number | null;
  restarts: number | null;
};

export type ServerUsageSample = {
  at: number;
  cpuLoad: number | null;
  cpus: number | null;
  memUsedMb: number | null;
  memTotalMb: number | null;
  diskUsedMb: number | null;
  diskTotalMb: number | null;
};

export type UsageAlertThresholds = {
  cpuPercent: number;
  memoryPercent: number;
  diskPercent: number;
};

export type ProjectUsageInput = {
  projectId: string;
  projectSlug: string;
  serverId: string;
  window: UsageWindow;
  now: number;
  alertThresholds: UsageAlertThresholds;
  projectSamples: ProjectUsageSample[];
  serverSamples: ServerUsageSample[];
};

export type MetricSummary = {
  mean: number | null;
  p95: number | null;
  sampleCount: number;
};

export type DiskGrowthTrend = {
  source: "shared_server";
  sampleCount: number;
  startAt: number;
  endAt: number;
  startUsedMb: number;
  endUsedMb: number;
  changeMb: number;
  elapsedHours: number;
  mbPerDay: number;
  monotonicNondecreasing: boolean;
};

export type ProjectUsageSummary = {
  projectId: string;
  projectSlug: string;
  serverId: string;
  window: UsageWindow;
  windowHours: number;
  dataCoverage: {
    retentionLimitHours: number;
    effectiveWindowHours: number;
    projectHours: number;
    serverHours: number;
    combinedHours: number;
    retentionLimited: boolean;
    projectSampleCount: number;
    serverSampleCount: number;
  };
  cpu: MetricSummary;
  memory: MetricSummary & { unit: "MB" };
  restartCount: number | null;
  restartCounterResets: number;
  restartSampleCount: number;
  server: {
    cpu: MetricSummary & { unit: "percent_of_host_capacity" };
    memory: MetricSummary & {
      unit: "percent_of_host_capacity";
      meanUsedMb: number | null;
      p95UsedMb: number | null;
      minimumMeasuredTotalMb: number | null;
    };
    disk: MetricSummary & {
      unit: "percent_of_host_capacity";
      growth: DiskGrowthTrend | null;
    };
  };
  alertThresholds: UsageAlertThresholds;
};

export type UsageRecommendation = {
  ruleId: string;
  scope: "project_service" | "shared_server";
  title: string;
  message: string;
  advisoryOnly: true;
  evidence: Record<string, number>;
};

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Linear interpolation over sorted values, with quantile in the inclusive 0..1 range. */
export function percentile(values: number[], quantile: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = Math.min(1, Math.max(0, quantile)) * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const fraction = position - lower;
  return sorted[lower] + (sorted[upper] - sorted[lower]) * fraction;
}

function summarize(values: Array<number | null>): MetricSummary {
  const present = values.filter((value): value is number => value !== null && Number.isFinite(value));
  return {
    mean: mean(present),
    p95: percentile(present, 0.95),
    sampleCount: present.length,
  };
}

function inWindow<T extends { at: number }>(samples: T[], cutoff: number, now: number): T[] {
  return samples
    .filter((sample) => Number.isFinite(sample.at) && sample.at >= cutoff && sample.at <= now)
    .sort((a, b) => a.at - b.at);
}

function spanHours(samples: Array<{ at: number }>): number {
  if (samples.length < 2) return 0;
  return Math.max(0, (samples[samples.length - 1].at - samples[0].at) / 3_600_000);
}

function overlappingSpanHours(first: Array<{ at: number }>, second: Array<{ at: number }>): number {
  if (first.length < 2 || second.length < 2) return 0;
  const start = Math.max(first[0].at, second[0].at);
  const end = Math.min(first[first.length - 1].at, second[second.length - 1].at);
  return Math.max(0, (end - start) / 3_600_000);
}

function percent(used: number | null, total: number | null): number | null {
  if (used === null || total === null || total <= 0) return null;
  return Math.min(100, Math.max(0, (used / total) * 100));
}

function diskGrowth(samples: ServerUsageSample[]): DiskGrowthTrend | null {
  const points = samples.filter(
    (sample): sample is ServerUsageSample & { diskUsedMb: number } =>
      sample.diskUsedMb !== null && Number.isFinite(sample.diskUsedMb)
  );
  if (points.length < 2) return null;
  const first = points[0];
  const last = points[points.length - 1];
  const elapsedHours = (last.at - first.at) / 3_600_000;
  if (elapsedHours <= 0) return null;
  const changes = points.slice(1).map((point, index) => point.diskUsedMb - points[index].diskUsedMb);
  const changeMb = last.diskUsedMb - first.diskUsedMb;
  return {
    source: "shared_server",
    sampleCount: points.length,
    startAt: first.at,
    endAt: last.at,
    startUsedMb: first.diskUsedMb,
    endUsedMb: last.diskUsedMb,
    changeMb,
    elapsedHours,
    mbPerDay: (changeMb / elapsedHours) * 24,
    monotonicNondecreasing: changes.every((change) => change >= 0),
  };
}

function countRestarts(samples: ProjectUsageSample[]): {
  restartCount: number | null;
  counterResets: number;
  sampleCount: number;
} {
  const counters = samples.filter(
    (sample): sample is ProjectUsageSample & { restarts: number } =>
      sample.restarts !== null && Number.isFinite(sample.restarts)
  );
  if (counters.length < 2) return { restartCount: null, counterResets: 0, sampleCount: counters.length };
  let restartCount = 0;
  let counterResets = 0;
  for (let index = 1; index < counters.length; index += 1) {
    const change = counters[index].restarts - counters[index - 1].restarts;
    if (change >= 0) restartCount += change;
    else counterResets += 1;
  }
  return { restartCount, counterResets, sampleCount: counters.length };
}

export function aggregateProjectUsage(input: ProjectUsageInput): ProjectUsageSummary {
  const windowHours = USAGE_WINDOWS[input.window];
  const cutoff = input.now - windowHours * 3_600_000;
  const projectSamples = inWindow(input.projectSamples, cutoff, input.now);
  const serverSamples = inWindow(input.serverSamples, cutoff, input.now);
  const effectiveWindowHours = Math.min(windowHours, USAGE_RETENTION_HOURS);
  const hostCpu = serverSamples.map((sample) =>
    sample.cpuLoad !== null && sample.cpus !== null && sample.cpus > 0
      ? percent(sample.cpuLoad, sample.cpus)
      : null
  );
  const hostMemory = serverSamples.map((sample) => percent(sample.memUsedMb, sample.memTotalMb));
  const hostDisk = serverSamples.map((sample) => percent(sample.diskUsedMb, sample.diskTotalMb));
  const usedMemory = serverSamples.map((sample) => sample.memUsedMb);
  const memoryTotals = serverSamples
    .map((sample) => sample.memTotalMb)
    .filter((value): value is number => value !== null && value > 0 && Number.isFinite(value));
  const restarts = countRestarts(projectSamples);
  const projectHours = spanHours(projectSamples);
  const serverHours = spanHours(serverSamples);

  return {
    projectId: input.projectId,
    projectSlug: input.projectSlug,
    serverId: input.serverId,
    window: input.window,
    windowHours,
    dataCoverage: {
      retentionLimitHours: USAGE_RETENTION_HOURS,
      effectiveWindowHours,
      projectHours,
      serverHours,
      combinedHours: overlappingSpanHours(projectSamples, serverSamples),
      retentionLimited: windowHours > USAGE_RETENTION_HOURS,
      projectSampleCount: projectSamples.length,
      serverSampleCount: serverSamples.length,
    },
    cpu: summarize(projectSamples.map((sample) => sample.cpuPercent)),
    memory: { ...summarize(projectSamples.map((sample) => sample.memMb)), unit: "MB" },
    restartCount: restarts.restartCount,
    restartCounterResets: restarts.counterResets,
    restartSampleCount: restarts.sampleCount,
    server: {
      cpu: { ...summarize(hostCpu), unit: "percent_of_host_capacity" },
      memory: {
        ...summarize(hostMemory),
        unit: "percent_of_host_capacity",
        meanUsedMb: mean(usedMemory.filter((value): value is number => value !== null && Number.isFinite(value))),
        p95UsedMb: percentile(usedMemory.filter((value): value is number => value !== null && Number.isFinite(value)), 0.95),
        minimumMeasuredTotalMb: memoryTotals.length ? Math.min(...memoryTotals) : null,
      },
      disk: {
        ...summarize(hostDisk),
        unit: "percent_of_host_capacity",
        growth: diskGrowth(serverSamples),
      },
    },
    alertThresholds: { ...input.alertThresholds },
  };
}

const MINIMUM_SUSTAINED_SAMPLES = 12;
const MINIMUM_WINDOW_COVERAGE = 0.8;
const LOW_ALERT_THRESHOLD_RATIO = 0.5;
const HIGH_MEMORY_CAPACITY_RATIO = 0.85;

function hasSustainedCoverage(summary: ProjectUsageSummary): boolean {
  const requiredHours = summary.dataCoverage.effectiveWindowHours * MINIMUM_WINDOW_COVERAGE;
  return (
    summary.dataCoverage.combinedHours >= requiredHours &&
    summary.dataCoverage.projectSampleCount >= MINIMUM_SUSTAINED_SAMPLES &&
    summary.dataCoverage.serverSampleCount >= MINIMUM_SUSTAINED_SAMPLES &&
    summary.restartSampleCount >= MINIMUM_SUSTAINED_SAMPLES
  );
}

export function recommendUsage(summary: ProjectUsageSummary): UsageRecommendation[] {
  const recommendations: UsageRecommendation[] = [];
  const stable =
    hasSustainedCoverage(summary) &&
    summary.restartCount === 0 &&
    summary.restartCounterResets === 0 &&
    summary.restartSampleCount >= 2;

  if (
    stable &&
    summary.server.cpu.p95 !== null &&
    summary.server.cpu.sampleCount >= MINIMUM_SUSTAINED_SAMPLES &&
    summary.alertThresholds.cpuPercent > 0 &&
    summary.server.cpu.p95 <= summary.alertThresholds.cpuPercent * LOW_ALERT_THRESHOLD_RATIO
  ) {
    recommendations.push({
      ruleId: "cpu-alert-threshold-headroom",
      scope: "shared_server",
      title: "CPU alert threshold headroom",
      message: `The shared server's CPU p95 was ${summary.server.cpu.p95.toFixed(1)}% against this project's ${summary.alertThresholds.cpuPercent}% CPU alert threshold across sustained samples. Consider a lower threshold if earlier alerts are useful; review before changing it.`,
      advisoryOnly: true,
      evidence: {
        hostCpuP95Percent: summary.server.cpu.p95,
        configuredAlertThresholdPercent: summary.alertThresholds.cpuPercent,
        thresholdRatio: summary.server.cpu.p95 / summary.alertThresholds.cpuPercent,
        projectSampleCount: summary.dataCoverage.projectSampleCount,
        serverSampleCount: summary.dataCoverage.serverSampleCount,
        projectCoverageHours: summary.dataCoverage.projectHours,
        serverCoverageHours: summary.dataCoverage.serverHours,
        effectiveWindowHours: summary.dataCoverage.effectiveWindowHours,
        minimumCoverageRatio: MINIMUM_WINDOW_COVERAGE,
        minimumSamples: MINIMUM_SUSTAINED_SAMPLES,
        observedRestarts: summary.restartCount ?? 0,
        restartCounterResets: summary.restartCounterResets,
        restartSampleCount: summary.restartSampleCount,
      },
    });
  }

  if (
    stable &&
    summary.server.memory.p95 !== null &&
    summary.server.memory.sampleCount >= MINIMUM_SUSTAINED_SAMPLES &&
    summary.alertThresholds.memoryPercent > 0 &&
    summary.server.memory.p95 <= summary.alertThresholds.memoryPercent * LOW_ALERT_THRESHOLD_RATIO
  ) {
    recommendations.push({
      ruleId: "memory-alert-threshold-headroom",
      scope: "shared_server",
      title: "Memory alert threshold headroom",
      message: `The shared server's memory p95 was ${summary.server.memory.p95.toFixed(1)}% against this project's ${summary.alertThresholds.memoryPercent}% memory alert threshold across sustained samples. Consider a lower threshold if earlier alerts are useful; review before changing it.`,
      advisoryOnly: true,
      evidence: {
        hostMemoryP95Percent: summary.server.memory.p95,
        configuredAlertThresholdPercent: summary.alertThresholds.memoryPercent,
        thresholdRatio: summary.server.memory.p95 / summary.alertThresholds.memoryPercent,
        projectSampleCount: summary.dataCoverage.projectSampleCount,
        serverSampleCount: summary.dataCoverage.serverSampleCount,
        projectCoverageHours: summary.dataCoverage.projectHours,
        serverCoverageHours: summary.dataCoverage.serverHours,
        effectiveWindowHours: summary.dataCoverage.effectiveWindowHours,
        minimumCoverageRatio: MINIMUM_WINDOW_COVERAGE,
        minimumSamples: MINIMUM_SUSTAINED_SAMPLES,
        observedRestarts: summary.restartCount ?? 0,
        restartCounterResets: summary.restartCounterResets,
        restartSampleCount: summary.restartSampleCount,
      },
    });
  }

  const serviceMemoryP95Mb = summary.memory.p95;
  const serverMemoryTotalMb = summary.server.memory.minimumMeasuredTotalMb;
  if (
    serviceMemoryP95Mb !== null &&
    serverMemoryTotalMb !== null &&
    serverMemoryTotalMb > 0 &&
    summary.memory.sampleCount >= MINIMUM_SUSTAINED_SAMPLES &&
    summary.dataCoverage.projectHours >= summary.dataCoverage.effectiveWindowHours * MINIMUM_WINDOW_COVERAGE &&
    serviceMemoryP95Mb / serverMemoryTotalMb >= HIGH_MEMORY_CAPACITY_RATIO
  ) {
    const capacityRatio = serviceMemoryP95Mb / serverMemoryTotalMb;
    recommendations.push({
      ruleId: "service-memory-near-host-capacity",
      scope: "project_service",
      title: "Service memory is near measured host capacity",
      message: `This service's memory p95 was ${(capacityRatio * 100).toFixed(1)}% of the server's smallest measured total memory in this window. Review service memory use and host capacity; Egg has no per-project memory ceiling in these samples.`,
      advisoryOnly: true,
      evidence: {
        serviceMemoryP95Mb,
        minimumMeasuredServerMemoryTotalMb: serverMemoryTotalMb,
        hostCapacityRatio: capacityRatio,
        proximityThresholdRatio: HIGH_MEMORY_CAPACITY_RATIO,
        memorySampleCount: summary.memory.sampleCount,
        projectCoverageHours: summary.dataCoverage.projectHours,
        effectiveWindowHours: summary.dataCoverage.effectiveWindowHours,
        minimumCoverageRatio: MINIMUM_WINDOW_COVERAGE,
        minimumSamples: MINIMUM_SUSTAINED_SAMPLES,
      },
    });
  }

  const growth = summary.server.disk.growth;
  const minimumTrendHours = Math.min(24, summary.dataCoverage.effectiveWindowHours * MINIMUM_WINDOW_COVERAGE);
  if (
    growth &&
    growth.sampleCount >= 3 &&
    growth.elapsedHours >= minimumTrendHours &&
    growth.changeMb > 0 &&
    growth.monotonicNondecreasing
  ) {
    recommendations.push({
      ruleId: "shared-disk-growth-positive",
      scope: "shared_server",
      title: "Shared server disk is growing",
      message: `Measured shared-server disk use increased by ${growth.changeMb.toFixed(1)} MB (${growth.mbPerDay.toFixed(1)} MB/day) across ${growth.sampleCount} nondecreasing samples. This trend is not attributable to this project alone.`,
      advisoryOnly: true,
      evidence: {
        startUsedMb: growth.startUsedMb,
        endUsedMb: growth.endUsedMb,
        changeMb: growth.changeMb,
        elapsedHours: growth.elapsedHours,
        mbPerDay: growth.mbPerDay,
        startAt: growth.startAt,
        endAt: growth.endAt,
        diskSampleCount: growth.sampleCount,
        minimumSamples: 3,
        minimumTrendHours,
        minimumGrowthMb: 0,
        monotonicNondecreasing: 1,
      },
    });
  }

  return recommendations;
}

export function analyzeProjectUsage(input: ProjectUsageInput): {
  usage: ProjectUsageSummary;
  recommendations: UsageRecommendation[];
} {
  const usage = aggregateProjectUsage(input);
  return { usage, recommendations: recommendUsage(usage) };
}
