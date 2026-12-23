import { describe, expect, it } from "vitest";
import {
  buildTimeline,
  explainFailure,
  formatStageDuration,
  type TimelineDeployment,
  type TimelineLog,
  type TimelineMetric,
} from "@/lib/deploy-timeline";

const T0 = Date.parse("2026-11-13T10:00:00.000Z");
const at = (seconds: number) => new Date(T0 + seconds * 1000);

const base: TimelineDeployment = {
  state: "queued",
  source: "manual",
  env: "production",
  port: 5173,
  error: null,
  createdAt: at(0),
  startedAt: null,
  activationStartedAt: null,
  finishedAt: null,
};

const log = (seconds: number, message: string, level = "info"): TimelineLog => ({ at: at(seconds), level, message });
const metric = (stage: string, from: number, to: number, outcome: "ok" | "failed" = "ok"): TimelineMetric => ({
  stage,
  startedAt: at(from),
  finishedAt: at(to),
  durationMs: (to - from) * 1000,
  outcome,
});

const status = (t: ReturnType<typeof buildTimeline>) => Object.fromEntries(t.stages.map((s) => [s.key, s.status]));

/** The log of a deploy that reached the start of the build. */
const beforeBuild = [
  log(1, "Deploying recipe-api (production) to sam@sam.hackclub.app"),
  log(5, "Commit 837638e: Add pagination"),
  log(6, "Packed source: 1.2 MB"),
  log(7, "Connecting to your Nest container"),
  log(9, "Uploading 1.2 MB of source"),
  log(12, "Unpacked the source"),
  log(12, "Building on your container, capped at 1024 MB of memory and 100% of one core's time, for at most 15 minutes. Your app keeps running."),
  log(13, "Installing: npm ci"),
  log(30, "Building: npm run build"),
];
const preMetrics = [metric("source", 1, 6), metric("upload", 9, 11), metric("lock_wait", 11, 11), metric("unpack", 11, 12)];

describe("worker deployment progress", () => {
  it("uses process readiness instead of a nonexistent HTTP port", () => {
    const t = buildTimeline({ ...base, listenPort: null, state: "deploying", startedAt: at(1), activationStartedAt: at(10) }, [], [log(12, "Checking that the worker stays active")]);
    const readiness = t.stages.find((s) => s.key === "health");
    expect(readiness?.status).toBe("current");
  });

  it("explains worker failure and restoration without web health instructions", () => {
    const t = buildTimeline({ ...base, workloadKind: "worker", listenPort: null, port: 0, state: "error", startedAt: at(1), finishedAt: at(20), error: "The worker did not stay active. Check its logs and start command." }, [metric("health", 12, 18, "failed")], [log(12, "Checking that the worker stays active"), log(18, "Reverting to the previous release"), log(20, "The previous release is serving traffic again.")]);
    expect(t.failure?.stage).toBe("health");
    expect(status(t).reverted).toBe("done");
  });

  it("reports a successful worker as running", () => {
    const t = buildTimeline({ ...base, listenPort: null, port: 0, state: "ready", startedAt: at(1), finishedAt: at(20) }, [metric("health", 12, 18)], [log(18, "Worker is active")]);
    expect(t.outcome).toBe("live");
    expect(t.liveNote).not.toBeNull();
  });
});

describe("live notes", () => {
  it("has a live note for a ready web deployment too", () => {
    const t = buildTimeline({ ...base, state: "ready", startedAt: at(1), finishedAt: at(70) });
    expect(t.outcome).toBe("live");
    expect(t.liveNote).not.toBeNull();
  });

  it("has no live note while a deployment is still running", () => {
    const t = buildTimeline(base);
    expect(t.outcome).toBe("running");
    expect(t.liveNote).toBeNull();
  });
});

describe("buildTimeline: a successful production deploy", () => {
  const dep: TimelineDeployment = { ...base, state: "ready", startedAt: at(1), activationStartedAt: at(62), finishedAt: at(70) };
  const metrics = [...preMetrics, metric("build", 12, 61), metric("activation", 62, 64), metric("health", 64, 69)];
  const logs = [
    ...beforeBuild,
    log(61, "Build finished"),
    log(64, "Waiting for the app to answer on port 5173"),
    log(69, "Healthy: HTTP 200 on port 5173"),
    log(70, "Live on port 5173. Map your domain to this port in the Nest dashboard."),
  ];
  const t = buildTimeline(dep, metrics, logs);

  it("has every stage done, in order, ending live", () => {
    expect(t.stages.map((s) => s.key)).toEqual(["queued", "preparing", "building", "starting", "health", "live"]);
    expect(t.stages.every((s) => s.status === "done")).toBe(true);
    expect(t.outcome).toBe("live");
    expect(t.failure).toBeNull();
  });

  it("gives the time each stage was reached and how long it took", () => {
    const by = Object.fromEntries(t.stages.map((s) => [s.key, s]));
    expect(by.queued.at).toBe(at(0).toISOString());
    expect(by.queued.durationMs).toBe(1000);
    expect(by.preparing.at).toBe(at(1).toISOString());
    expect(by.preparing.durationMs).toBe(11_000);
    expect(by.building.at).toBe(at(12).toISOString());
    expect(by.building.durationMs).toBe(49_000);
    expect(by.starting.at).toBe(at(62).toISOString());
    expect(by.health.at).toBe(at(64).toISOString());
    expect(by.health.durationMs).toBe(5000);
    expect(by.health.detail).toBe("HTTP 200 on port 5173");
    expect(by.live.at).toBe(at(70).toISOString());
  });

});

describe("buildTimeline: a deploy that is running", () => {
  it("is queued before a worker takes it", () => {
    const t = buildTimeline(base);
    expect(status(t)).toEqual({ queued: "current", preparing: "pending", building: "pending", starting: "pending", health: "pending", live: "pending" });
    expect(t.outcome).toBe("running");
  });

  it("is preparing while it clones, and says what it is doing", () => {
    const t = buildTimeline({ ...base, state: "building", startedAt: at(1) }, [], [log(1, "Deploying recipe-api (production) to sam@host")]);
    expect(status(t).queued).toBe("done");
    expect(status(t).preparing).toBe("current");
    expect(t.stages[1].durationMs).toBeNull();
  });

  it("is building once the build starts, naming the step", () => {
    const t = buildTimeline({ ...base, state: "building", startedAt: at(1) }, preMetrics, beforeBuild);
    expect(status(t).preparing).toBe("done");
    expect(status(t).building).toBe("current");
    expect(t.stages[2].at).toBe(at(12).toISOString());
  });

  it("is starting while the state is deploying, then health checking once it waits for the app", () => {
    const deploying = { ...base, state: "deploying", startedAt: at(1), activationStartedAt: at(62) };
    const metrics = [...preMetrics, metric("build", 12, 61)];
    const starting = buildTimeline(deploying, metrics, [...beforeBuild, log(61, "Build finished")]);
    expect(status(starting).building).toBe("done");
    expect(status(starting).starting).toBe("current");

    const health = buildTimeline(deploying, [...metrics, metric("activation", 62, 64)], [
      ...beforeBuild,
      log(64, "Waiting for the app to answer on port 5173"),
    ]);
    expect(status(health).starting).toBe("done");
    expect(status(health).health).toBe("current");
    expect(health.stages[4].at).toBe(at(64).toISOString());
  });

  it("skips the build for a project without a build step", () => {
    const logs = [...beforeBuild.slice(0, 5), log(12, "Unpacked the source"), log(12, "No build step for this project.")];
    const t = buildTimeline(
      { ...base, state: "deploying", startedAt: at(1), activationStartedAt: at(14) },
      [...preMetrics, metric("activation", 14, 15)],
      logs
    );
    expect(status(t).building).toBe("skipped");
    expect(status(t).preparing).toBe("done");
    expect(t.stages[1].durationMs).toBe(13_000);
  });
});

describe("buildTimeline: a health check failure with a revert", () => {
  const dep: TimelineDeployment = {
    ...base,
    state: "error",
    startedAt: at(1),
    activationStartedAt: at(62),
    finishedAt: at(130),
    error: "The new release did not become healthy on port 5173. Make sure your app listens on the PORT environment variable and on 0.0.0.0.",
  };
  const metrics = [...preMetrics, metric("build", 12, 61), metric("activation", 62, 64), metric("health", 64, 109, "failed")];
  const logs = [
    ...beforeBuild,
    log(64, "Waiting for the app to answer on port 5173"),
    log(109, "No healthy response on port 5173 after 45s"),
    log(110, "Last log lines from egg-recipe-api.service:", "warn"),
    log(111, "Reverting to the previous release", "warn"),
    log(125, "The previous release is serving traffic again."),
  ];
  const t = buildTimeline(dep, metrics, logs);

  it("fails at the health check and shows the revert", () => {
    expect(t.stages.map((s) => s.key)).toEqual(["queued", "preparing", "building", "starting", "health", "reverted", "live"]);
    expect(status(t)).toEqual({ queued: "done", preparing: "done", building: "done", starting: "done", health: "failed", reverted: "done", live: "skipped" });
    expect(t.outcome).toBe("failed");
    expect(t.stages[4].durationMs).toBe(45_000);
    expect(t.stages[5].at).toBe(at(111).toISOString());
  });

  it("reports a revert that did not come back", () => {
    const failedBack = buildTimeline(dep, metrics, [
      ...logs.slice(0, -1),
      log(125, "The previous release did not come back either. Check the logs."),
    ]);
    expect(status(failedBack).reverted).toBe("failed");
    expect(failedBack.failure?.stage).toBe("health");
  });

  it("still finds the health stage when the log was cut off and no measurement exists", () => {
    const bare = buildTimeline(dep, [], []);
    expect(bare.failure?.stage).toBe("health");
    expect(status(bare).health).toBe("failed");
  });

  it("shows the revert as in progress while it happens", () => {
    const t2 = buildTimeline({ ...dep, state: "deploying", error: null, finishedAt: null }, metrics, logs.slice(0, -1));
    expect(status(t2).health).toBe("failed");
    expect(status(t2).reverted).toBe("current");
    expect(t2.outcome).toBe("running");
  });
});

describe("buildTimeline: a clone failure", () => {
  const dep: TimelineDeployment = {
    ...base,
    state: "error",
    startedAt: at(1),
    finishedAt: at(4),
    error: "Could not clone the repository. Check the branch name and that Egg has access to it.",
  };
  const t = buildTimeline(dep, [metric("source", 1, 4, "failed")], [log(1, "Deploying recipe-api (production) to sam@host"), log(4, "Could not clone the repository. Check the branch name and that Egg has access to it.", "error")]);

  it("fails at preparing and leaves later stages unreached", () => {
    expect(status(t)).toEqual({ queued: "done", preparing: "failed", building: "skipped", starting: "skipped", health: "skipped", live: "skipped" });
    expect(t.stages[1].durationMs).toBe(3000);
    expect(t.stages[2].detail).toBe("Not reached");
  });

});

describe("buildTimeline: a build failure", () => {
  const dep: TimelineDeployment = {
    ...base,
    state: "error",
    startedAt: at(1),
    finishedAt: at(40),
    error: "The build failed (exit 1). Your app is still running.",
  };
  const metrics = [...preMetrics, metric("build", 12, 39, "failed")];
  const t = buildTimeline(dep, metrics, [...beforeBuild, log(39, "Removed the unfinished release folder. Your running app was not changed.")]);

  it("fails at building", () => {
    expect(status(t)).toEqual({ queued: "done", preparing: "done", building: "failed", starting: "skipped", health: "skipped", live: "skipped" });
    expect(t.stages[2].durationMs).toBe(27_000);
  });

});

describe("buildTimeline: a canceled deploy", () => {
  it("marks the stage it was in as canceled", () => {
    const t = buildTimeline(
      { ...base, state: "canceled", startedAt: at(1), finishedAt: at(20), error: "Canceled" },
      [...preMetrics, metric("build", 12, 20, "failed")],
      beforeBuild
    );
    expect(status(t)).toEqual({ queued: "done", preparing: "done", building: "canceled", starting: "skipped", health: "skipped", live: "skipped" });
    expect(t.outcome).toBe("canceled");
    expect(t.failure).toBeNull();
    expect(t.stages[3].at).toBeNull();
  });

  it("is canceled while still queued", () => {
    const t = buildTimeline({ ...base, state: "canceled", finishedAt: at(3), error: "Canceled" });
    expect(status(t).queued).toBe("canceled");
    expect(status(t).preparing).toBe("skipped");
  });
});

describe("buildTimeline: other shapes", () => {
  it("shows a rollback without clone or build stages", () => {
    const dep: TimelineDeployment = { ...base, source: "rollback", state: "ready", startedAt: at(1), activationStartedAt: at(2), finishedAt: at(9) };
    const t = buildTimeline(dep, [], [log(1, "Rolling recipe-api back to release 1234abcd"), log(8, "Healthy: HTTP 200 on port 5173"), log(9, "Rollback complete. Database changes are not reversed.")]);
    expect(t.stages.map((s) => s.key)).toEqual(["queued", "starting", "health", "live"]);
    expect(t.stages.every((s) => s.status === "done")).toBe(true);
  });

  it("fails a rollback at the health check", () => {
    const dep: TimelineDeployment = {
      ...base, source: "rollback", state: "error", startedAt: at(1), activationStartedAt: at(2), finishedAt: at(50),
      error: "The older release did not become healthy, so nothing was changed.",
    };
    const t = buildTimeline(dep, [], [log(49, "No healthy response on port 5173 after 45s")]);
    expect(status(t)).toEqual({ queued: "done", starting: "done", health: "failed", live: "skipped" });
  });

  it("calls a deployment that ended before it started a queue failure", () => {
    const t = buildTimeline({ ...base, state: "error", finishedAt: at(2), error: "The deployment actor no longer has permission to deploy this project." });
    expect(status(t).queued).toBe("failed");
  });

  it("copes with a dropped log: a ready deploy is done without times", () => {
    const t = buildTimeline({ ...base, state: "ready", startedAt: at(1), finishedAt: at(70) });
    expect(t.stages.every((s) => s.status === "done")).toBe(true);
    expect(t.stages[2].at).toBeNull();
  });

  it("accepts ISO strings as well as dates", () => {
    const t = buildTimeline({ ...base, createdAt: at(0).toISOString(), state: "queued" });
    expect(t.stages[0].at).toBe(at(0).toISOString());
  });
});

describe("explainFailure", () => {
  it("keeps an unknown raw failure distinct from known classifications", () => {
    const result = explainFailure({ error: "Something odd happened" });
    expect(result.known).toBe(false);
    expect(result.recorded).toBe("Something odd happened");
    expect(result.plainMessage).toBeNull();
    expect(result.plainLine).toBeNull();
  });
});
describe("formatStageDuration", () => {
  it("writes short spans plainly", () => {
    expect(formatStageDuration(400)).toBe("under 1s");
    expect(formatStageDuration(12_000)).toBe("12s");
    expect(formatStageDuration(65_000)).toBe("1m 5s");
    expect(formatStageDuration(null)).toBeNull();
  });
});
