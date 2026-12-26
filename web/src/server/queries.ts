import { cache } from "react";
import { and, asc, count, desc, eq, gte, inArray, lte, max, or, sql } from "drizzle-orm";
import { getDb, schema } from "@/server/db";
import { shownMonitorState } from "@/server/deploy/app-state";
import type { BuildLocation, DeployState } from "@/server/db/schema";
import { isNestName, ownedParentOf } from "@/server/domain-policy";
import { notFound } from "@/server/http";
import { projectsThatMayHaveDiverged } from "@/server/reapply";
import { pageLimit, selectDeploymentPage, type DeploymentFilter } from "@/server/deployment-page";
import { getServerForUser, listServers, publicServer } from "@/server/servers";
import { buildArgNames } from "@/server/deploy/docker-target";
import { parseWatchPaths } from "@/server/github/watch-paths";
import { notifySummary } from "@/server/notify";
import { getReadableProject } from "@/server/projects";
import { projectReadableBy } from "@/server/project-roles";
import { projectPushWebhook } from "@/server/providers/project-webhook";
import { RIGHT_SIZE_WINDOW_DAYS, suggestRightSize, type RightSize } from "@/server/right-size";
import { parseStoredCheck } from "@/server/deploy-regression";
import { statusUrl } from "@/server/status-page";
import { usageFromProbe } from "@/server/runtime-info";
import { durationText, timeAgo, uiState, type UiState } from "@/lib/status";
import { bucketPoints, type MetricRange } from "@/lib/metric-range";

/**
 * Read models for the dashboard. They return plain, serialisable objects with
 * times already formatted, so pages and client components can use them as is.
 */

export type ProjectView = {
  id: string;
  slug: string;
  name: string;
  /** Always "owner": projects are single-owner. */
  role?: "owner";
  repo: string | null;
  repoUrl: string;
  branch: string;
  runtime: string;
  workloadKind: "web" | "worker";
  deploymentMode: "native" | "dockerfile" | "compose" | "image";
  /** Docker-mode settings; null in native mode. */
  dockerfilePath: string | null;
  composeFilePath: string | null;
  composeService: string | null;
  prebuiltImage: string | null;
  /** Image apps only: the image, when Docker pulls it, and the registry login that pulls it. */
  imageRef: string | null;
  pullPolicy: "auto" | "always" | "cached";
  registryCredentialId: string | null;
  containerPort: number | null;
  /** Build stage to end the image at, or null for the last stage; used only in dockerfile mode. */
  dockerTargetStage: string | null;
  /** Glob path patterns a push must touch before an auto-deploy runs; empty matches every path. */
  watchPathsInclude: string[];
  /** Glob path patterns that never count towards an auto-deploy, even when an include pattern matched. */
  watchPathsExclude: string[];
  /** Names of the project's Docker build arguments, sorted. Values are sealed and never returned. */
  buildArgNames: string[];
  listenPort: number | null;
  servicePorts?: string | null;
  internalDomain?: string | null;
  startCommand: string | null;
  releaseCommand: string | null;
  port: number;
  healthPath: string;
  healthTimeoutSeconds: number;
  /** Null follows the server's own schedule. */
  healthIntervalSeconds: number | null;
  healthDeployIntervalSeconds: number;
  healthDeployWaitSeconds: number;
  /** Failed checks in a row before the app counts as down. Changed under Alerts. */
  failuresBeforeDown: number;
  /** When the app was stopped on purpose, or null while it is meant to run. */
  stoppedAt: string | null;
  autoDeploy: boolean;
  /** Whether submodules are fetched signed in with the Git connection. */
  privateSubmodules: boolean;
  /** Refuses deletion while on. Switched from the danger zone of the settings page. */
  deletionProtected: boolean;
  buildLocation: BuildLocation;
  /** True when a deploy hook exists. The URL is only ever shown when it is created. */
  hookActive: boolean;
  hookCreatedAt: string | null;
  /** Only on projects whose Git host has a push webhook: its address, and whether its secret is set. */
  pushWebhook?: ReturnType<typeof projectPushWebhook>;
  notify: { kind: "discord" | "slack"; on: "all" | "failures" } | null;
  serverId: string;
  nestUsername: string;
  /** The SSH host of the server, so a screen can show `name.hackclub.app` for Nest and `user@host` for any other server. */
  serverHost: string;
  domains: string[];
  /** State of the most recent deployment, or null if never deployed. */
  state: UiState | null;
  lastCommit: string | null;
  lastSha: string | null;
  /** Full SHA of the most recent deployment, for linking to the commit. */
  lastShaFull: string | null;
  lastAge: string | null;
  latestDeploymentId: string | null;
  /**
   * What the dashboard shows for the project: the live production release, else the newest production
   * deployment. The fields above are the newest deployment of any environment, previews included.
   */
  production?: {
    state: UiState;
    commit: string | null;
    sha: string | null;
    shaFull: string | null;
    age: string;
    /** A later production deployment that is not live: still running, or failed. */
    newer: "building" | "error" | null;
  } | null;
  /** Result of the worker's last uptime check. */
  monitor: "unknown" | "up" | "down";
  monitorSince: string | null;
  analyticsKey: string | null;
  statusUrl: string | null;
  /** Owner opt-in: the latest deployments are listed on the Egg homepage (public repositories only). */
  homepageFeed: boolean;
  /** True when Egg can check the repository with GitHub, which listing on the homepage needs. */
  homepageFeedPossible: boolean;
};

export type DeploymentView = {
  id: string;
  projectId: string;
  projectSlug: string;
  projectName: string;
  /** `owner/name` of the GitHub repository, or null when the project has none. */
  repo: string | null;
  env: "production" | "preview";
  state: UiState;
  rawState: string;
  source: string;
  branch: string;
  sha: string | null;
  commit: string | null;
  /** Pull request number for previews built from one. */
  pr: number | null;
  author: string | null;
  age: string;
  duration: string;
  /** Build time in milliseconds, or null while it is still running or never started. */
  durationMs: number | null;
  port: number;
  isCurrent: boolean;
  /** The live release, when the server may no longer run it, so it can be applied again. */
  canReapply?: boolean;
  cleanedUp: boolean;
  error: string | null;
  createdAt: string;
  /** Always true for the owner unless a caller explicitly hides actions. */
  canAct?: boolean;
  /** The owner stopped the app, so production deploys and rollbacks are off until they press Start. */
  appStopped?: boolean;
};

type DeploymentRow = typeof schema.deployments.$inferSelect;

function toDeploymentView(
  d: DeploymentRow,
  project: { id: string; userId: string; slug: string; name: string; repoFullName: string | null; stoppedAt?: Date | null },
  userId: string,
  canAct = true,
  diverged: ReadonlySet<string> = new Set()
): DeploymentView {
  return {
    id: d.id,
    projectId: project.id,
    projectSlug: project.userId === userId ? project.slug : `~${project.id}`,
    projectName: project.name,
    canAct,
    appStopped: Boolean(project.stoppedAt),
    repo: project.repoFullName,
    env: d.env,
    state: uiState(d.state),
    rawState: d.state,
    source: d.source,
    branch: d.branch,
    sha: d.commitSha,
    commit: d.commitMessage,
    pr: d.prNumber,
    author: d.author,
    age: timeAgo(d.createdAt),
    duration: durationText(d.startedAt, d.finishedAt),
    durationMs: d.startedAt && d.finishedAt ? Math.max(0, d.finishedAt.getTime() - d.startedAt.getTime()) : null,
    port: d.port,
    isCurrent: d.isCurrent,
    canReapply: d.isCurrent && d.env === "production" && diverged.has(d.projectId),
    cleanedUp: d.cleanedUp,
    error: d.error,
    createdAt: d.createdAt.toISOString(),
  };
}

const liveProduction = (d: DeploymentRow) => d.isCurrent && d.env === "production";

function productionSummary(live: DeploymentRow | undefined, newest: DeploymentRow | undefined): ProjectView["production"] {
  const shown = live ?? newest;
  if (!shown) return null;
  const later = newest && newest.id !== shown.id && newest.createdAt >= shown.createdAt ? uiState(newest.state) : null;
  return {
    state: uiState(shown.state),
    commit: shown.commitMessage,
    sha: shown.commitSha?.slice(0, 7) ?? null,
    shaFull: shown.commitSha,
    age: timeAgo(shown.createdAt),
    newer: later === "error" ? "error" : later === "building" || later === "queued" ? "building" : null,
  };
}

async function viewsOf(
  rows: Array<{ d: DeploymentRow; p: Parameters<typeof toDeploymentView>[1] }>,
  userId: string
): Promise<DeploymentView[]> {
  const diverged = await projectsThatMayHaveDiverged(rows.map(({ d }) => d).filter(liveProduction));
  return rows.map(({ d, p }) => toDeploymentView(d, p, userId, true, diverged));
}

async function loadProjectViews(userId: string): Promise<ProjectView[]> {
  const db = await getDb();
  const projects = await db
    .select({ p: schema.projects, nest: schema.servers.nestUsername, host: schema.servers.host })
    .from(schema.projects)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.projects.serverId))
    .where(projectReadableBy(userId))
    .orderBy(desc(schema.projects.createdAt));
  if (projects.length === 0) return [];

  const deployments = await db
    .select({ d: schema.deployments })
    .from(schema.projects)
    .innerJoin(schema.deployments, sql`${schema.deployments.id} = (select id from deployments latest where latest.project_id = ${schema.projects.id} order by latest.created_at desc, latest.id desc limit 1)`)
    .where(projectReadableBy(userId));
  const latest = new Map<string, DeploymentRow>();
  for (const { d } of deployments) {
    if (!latest.has(d.projectId)) latest.set(d.projectId, d);
  }

  const newestProduction = new Map(
    (await db
      .select({ d: schema.deployments })
      .from(schema.projects)
      .innerJoin(schema.deployments, sql`${schema.deployments.id} = (select id from deployments latest where latest.project_id = ${schema.projects.id} and latest.env = 'production' order by latest.created_at desc, latest.id desc limit 1)`)
      .where(projectReadableBy(userId))).map(({ d }) => [d.projectId, d]),
  );
  const live = new Map(
    (await db
      .select({ d: schema.deployments })
      .from(schema.projects)
      .innerJoin(schema.deployments, and(eq(schema.deployments.projectId, schema.projects.id), eq(schema.deployments.env, "production"), eq(schema.deployments.isCurrent, true)))
      .where(projectReadableBy(userId))).map(({ d }) => [d.projectId, d]),
  );

  const domains = await db
    .select()
    .from(schema.domains)
    .where(inArray(schema.domains.projectId, projects.map(({ p }) => p.id)));
  const domainsByProject = new Map<string, string[]>();
  for (const domain of domains) {
    if (!domain.projectId) continue;
    const list = domainsByProject.get(domain.projectId) ?? [];
    list.push(domain.domain);
    domainsByProject.set(domain.projectId, list);
  }

  return projects.map(({ p, nest, host }) => {
    const d = latest.get(p.id);
    return {
      id: p.id,
      slug: p.slug,
      name: p.name,
      role: "owner",
      repo: p.repoFullName,
      repoUrl: p.repoUrl,
      branch: p.productionBranch,
      runtime: p.runtime,
      workloadKind: p.workloadKind,
      deploymentMode: p.deploymentMode,
      dockerfilePath: p.dockerfilePath,
      composeFilePath: p.composeFilePath,
      composeService: p.composeService,
      prebuiltImage: p.prebuiltImage,
      imageRef: p.imageRef,
      pullPolicy: p.pullPolicy,
      registryCredentialId: p.registryCredentialId,
      containerPort: p.containerPort,
      dockerTargetStage: p.dockerTargetStage,
      watchPathsInclude: parseWatchPaths(p.watchPathsInclude),
      watchPathsExclude: parseWatchPaths(p.watchPathsExclude),
      buildArgNames: buildArgNames(p.buildArgs),
      listenPort: p.listenPort ?? (p.workloadKind === "worker" ? null : p.port),
      servicePorts: p.servicePorts,
      internalDomain: p.internalDomain,
      startCommand: p.startCommand,
      releaseCommand: p.releaseCommand,
      port: p.port,
      healthPath: p.healthPath,
      healthTimeoutSeconds: p.healthTimeoutSeconds,
      healthIntervalSeconds: p.healthIntervalSeconds,
      healthDeployIntervalSeconds: p.healthDeployIntervalSeconds,
      healthDeployWaitSeconds: p.healthDeployWaitSeconds,
      failuresBeforeDown: p.alertFailures,
      stoppedAt: p.stoppedAt ? p.stoppedAt.toISOString() : null,
      autoDeploy: p.autoDeploy,
      privateSubmodules: p.privateSubmodules,
      deletionProtected: p.deletionProtected,
      buildLocation: p.buildLocation,
      hookActive: Boolean(p.hookHash),
      hookCreatedAt: p.hookCreatedAt ? p.hookCreatedAt.toISOString() : null,
      pushWebhook: projectPushWebhook(p),
      notify: notifySummary(p),
      serverId: p.serverId,
      nestUsername: nest,
      serverHost: host,
      domains: domainsByProject.get(p.id) ?? [],
      state: d ? uiState(d.state) : null,
      lastCommit: d?.commitMessage ?? null,
      lastSha: d?.commitSha?.slice(0, 7) ?? null,
      lastShaFull: d?.commitSha ?? null,
      lastAge: d ? timeAgo(d.createdAt) : null,
      latestDeploymentId: d?.id ?? null,
      production: productionSummary(live.get(p.id), newestProduction.get(p.id)),
      monitor: shownMonitorState(p),
      monitorSince: p.monitorSince ? timeAgo(p.monitorSince) : null,
      analyticsKey: p.analyticsKey,
      statusUrl: p.statusKey ? statusUrl(p.statusKey) : null,
      homepageFeed: p.homepageFeed,
      homepageFeedPossible: Boolean(p.repoFullName) && p.installationId !== null,
    };
  });
}

/**
 * Every project a person has. The shell, the top bar and the page each ask for
 * this on one request; React runs the query once and hands the same answer to
 * all of them. (Outside a React render it simply runs every time.)
 */
export const projectViews = cache(loadProjectViews);

export type DeploymentPage = { rows: DeploymentView[]; nextCursor: string | null };

/**
 * One page of deployments, newest first. `cursor` is the `nextCursor` of the
 * previous page (an invalid one is a 400). The size is 25 unless asked, at most 100.
 */
export async function deploymentPage(
  userId: string,
  options: { projectId?: string; limit?: number; cursor?: string | null; filter?: DeploymentFilter } = {}
): Promise<DeploymentPage> {
  const { rows, nextCursor } = await selectDeploymentPage(userId, {
    projectId: options.projectId,
    cursor: options.cursor,
    filter: options.filter,
    limit: pageLimit(options.limit),
  });
  return { rows: await viewsOf(rows, userId), nextCursor };
}

/** The newest deployments in one list, 100 unless `limit` says otherwise. */
export async function deploymentViews(
  userId: string,
  options: { projectId?: string; limit?: number } = {}
): Promise<DeploymentView[]> {
  const { rows } = await selectDeploymentPage(userId, {
    projectId: options.projectId,
    limit: Math.max(1, Math.floor(options.limit ?? 100)),
  });
  return viewsOf(rows, userId);
}

export async function deploymentView(userId: string, deploymentId: string) {
  const db = await getDb();
  const row = await db
    .select({ d: schema.deployments, p: schema.projects })
    .from(schema.deployments)
    .innerJoin(schema.projects, eq(schema.projects.id, schema.deployments.projectId))
    .where(and(eq(schema.deployments.id, deploymentId), projectReadableBy(userId)))
    .get();
  if (!row) throw notFound("Deployment not found");
  const domains = await db
    .select()
    .from(schema.domains)
    .where(eq(schema.domains.projectId, row.p.id));
  return {
    deployment: (await viewsOf([row], userId))[0],
    /** The before/after comparison, or null while it is still waiting for 15 minutes of checks. */
    postDeployCheck: parseStoredCheck(row.d.postDeployCheck),
    /** A production deploy that became ready in the last 20 minutes and is not compared yet. */
    postDeployWaiting:
      row.d.state === "ready" &&
      row.d.env === "production" &&
      row.d.postDeployCheck === null &&
      row.d.finishedAt !== null &&
      Date.now() - row.d.finishedAt.getTime() < 20 * 60_000,
    project: {
      id: row.p.id,
      slug: row.p.slug,
      name: row.p.name,
      port: row.p.port,
    },
    domains: domains.map((x) => x.domain),
  };
}

async function loadServerViews(userId: string) {
  const rows = await listServers(userId);
  const db = await getDb();
  const counts = await db
    .select({ serverId: schema.projects.serverId, n: count() })
    .from(schema.projects)
    .where(eq(schema.projects.userId, userId))
    .groupBy(schema.projects.serverId);
  const projectsOn = new Map(counts.map((c) => [c.serverId, c.n]));
  return rows.map((r) => {
    const view = publicServer(r);
    return {
      ...view,
      projectCount: projectsOn.get(r.id) ?? 0,
      usage: view.probe ? usageFromProbe(view.probe, r.lastCheckedAt ?? new Date()) : null,
    };
  });
}

/** The person's servers, once per request, for the same reason as projectViews. */
export const serverViews = cache(loadServerViews);

export type ServerView = Awaited<ReturnType<typeof serverViews>>[number];

export type UsagePoint = {
  at: number;
  /** Each figure as a share of its total, 0 to 1. Null when it was not measured. */
  cpu: number | null;
  mem: number | null;
  disk: number | null;
};

const share = (used: number | null, total: number | null) =>
  used !== null && total ? Math.min(Math.max(used / total, 0), 1) : null;

/** Usage samples the worker took for one server, oldest first. */
export async function usageHistory(
  userId: string,
  serverId: string,
  hours = 24
): Promise<UsagePoint[]> {
  const server = await getServerForUser(userId, serverId);
  const db = await getDb();
  const since = new Date(Date.now() - hours * 3_600_000);
  const rows = await db
    .select()
    .from(schema.usageSamples)
    .where(and(eq(schema.usageSamples.serverId, server.id), gte(schema.usageSamples.at, since)))
    .orderBy(asc(schema.usageSamples.at));
  return rows.map((r) => ({
    at: r.at.getTime(),
    cpu: r.cpuLoad !== null && r.cpus ? Math.min(r.cpuLoad / r.cpus, 1) : null,
    mem: share(r.memUsedMb, r.memTotalMb),
    disk: share(r.diskUsedMb, r.diskTotalMb),
  }));
}

export async function domainViews(userId: string) {
  const db = await getDb();
  const rows = await db
    .select({
      d: schema.domains,
      nest: schema.servers.nestUsername,
      project: schema.projects.name,
    })
    .from(schema.domains)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.domains.serverId))
    .leftJoin(schema.projects, eq(schema.projects.id, schema.domains.projectId))
    .where(or(eq(schema.domains.userId, userId), projectReadableBy(userId)))
    .orderBy(schema.domains.createdAt);
  return rows.map(({ d, nest, project }) => {
    // A Nest name, or a subdomain of a domain already verified here, has no record to add.
    const kind = isNestName(d.domain, nest)
      ? "nest"
      : ownedParentOf(
            d.domain,
            rows.filter((r) => r.d.id !== d.id && r.d.serverId === d.serverId).map((r) => r.d)
          )
        ? "subdomain"
        : "custom";
    return {
      id: d.id,
      domain: d.domain,
      port: d.port,
      status: d.status,
      serverId: d.serverId,
      nestUsername: nest,
      projectName: project,
      projectId: d.projectId,
      kind: kind as "nest" | "subdomain" | "custom",
      cname: kind === "custom" ? `${nest}.hackclub.app` : null,
      txt: kind === "custom" ? `domain-verification=${nest}` : null,
      age: timeAgo(d.createdAt),
    };
  });
}

export type ProjectSamplePoint = {
  at: number;
  memMb: number | null;
  cpuPercent: number | null;
};

/** Memory and CPU samples of one project's service, oldest first. */
export async function projectMetrics(
  userId: string,
  projectId: string,
  hours = 24
): Promise<ProjectSamplePoint[]> {
  const project = await getReadableProject(userId, projectId);
  const db = await getDb();
  const since = new Date(Date.now() - hours * 3_600_000);
  const rows = await db
    .select()
    .from(schema.projectSamples)
    .where(and(eq(schema.projectSamples.projectId, project.id), gte(schema.projectSamples.at, since)))
    .orderBy(asc(schema.projectSamples.at));
  return rows.map((r) => ({ at: r.at.getTime(), memMb: r.memMb, cpuPercent: r.cpuPercent }));
}

/**
 * The resource suggestion for one project's service, computed from the same
 * monitor samples the charts use. Reading it is owner-only like every other
 * project read, and nothing is ever applied from here.
 */
export async function projectRightSize(userId: string, projectId: string): Promise<RightSize> {
  const project = await getReadableProject(userId, projectId);
  const db = await getDb();
  const since = new Date(Date.now() - RIGHT_SIZE_WINDOW_DAYS * 24 * 3_600_000);
  const rows = await db
    .select()
    .from(schema.projectSamples)
    .where(and(eq(schema.projectSamples.projectId, project.id), gte(schema.projectSamples.at, since)))
    .orderBy(asc(schema.projectSamples.at));
  return suggestRightSize(
    rows.map((r) => ({ at: r.at.getTime(), memMb: r.memMb, cpuPercent: r.cpuPercent })),
    Date.now()
  );
}

export type ProjectResource = {
  id: string;
  serverId: string;
  slug: string;
  name: string;
  /** Result of the worker's last uptime check. */
  monitor: "unknown" | "up" | "down";
  /** When the uptime state last changed, or null when it never has. */
  monitorSince: number | null;
  memNow: number | null;
  memPeak: number | null;
  cpuNow: number | null;
  cpuPeak: number | null;
  restarts: number | null;
  points: ProjectSamplePoint[];
};

/** What each of the user's projects used over the last `hours`, from the worker's samples. */
export async function projectResources(
  userId: string,
  hours = 24,
  range?: MetricRange
): Promise<ProjectResource[]> {
  const db = await getDb();
  const projects = await db
    .select({
      id: schema.projects.id,
      serverId: schema.projects.serverId,
      slug: schema.projects.slug,
      name: schema.projects.name,
      monitorState: schema.projects.monitorState,
      stoppedAt: schema.projects.stoppedAt,
      monitorSince: schema.projects.monitorSince,
    })
    .from(schema.projects)
    .where(eq(schema.projects.userId, userId))
    .orderBy(asc(schema.projects.name));
  if (projects.length === 0) return [];

  const since = new Date(Date.now() - hours * 3_600_000);
  const samples = await db
    .select()
    .from(schema.projectSamples)
    .where(
      and(
        inArray(
          schema.projectSamples.projectId,
          projects.map((p) => p.id)
        ),
        gte(schema.projectSamples.at, since)
      )
    )
    .orderBy(asc(schema.projectSamples.at));

  const byProject = new Map<string, typeof samples>();
  for (const r of samples) {
    const list = byProject.get(r.projectId) ?? [];
    list.push(r);
    byProject.set(r.projectId, list);
  }

  const now = Date.now();
  return projects.map(({ monitorState, stoppedAt, ...p }) => {
    const rows = byProject.get(p.id) ?? [];
    const raw = rows.map((r) => ({ at: r.at.getTime(), memMb: r.memMb, cpuPercent: r.cpuPercent }));
    // With a range, the points are averaged into that range's buckets.
    const points = range ? bucketPoints(raw, range, now) : raw;
    const mem = rows.filter((r) => r.memMb !== null);
    const cpu = rows.filter((r) => r.cpuPercent !== null);
    return {
      ...p,
      monitor: shownMonitorState({ monitorState, stoppedAt }),
      monitorSince: p.monitorSince ? p.monitorSince.getTime() : null,
      memNow: rows.at(-1)?.memMb ?? null,
      memPeak: mem.length ? Math.max(...mem.map((r) => r.memMb as number)) : null,
      cpuNow: rows.at(-1)?.cpuPercent ?? null,
      cpuPeak: cpu.length ? Math.max(...cpu.map((r) => r.cpuPercent as number)) : null,
      restarts: rows.at(-1)?.restarts ?? null,
      points,
    };
  });
}

export type DeploymentMetricPoint = {
  at: number;
  memMb: number | null;
  cpuPercent: number | null;
};

export type DeploymentServiceMetrics = {
  deploymentId: string;
  projectId: string;
  projectSlug: string;
  hours: number;
  sampleCount: number;
  memPeakMb: number | null;
  cpuPeakPercent: number | null;
  points: DeploymentMetricPoint[];
};

/**
 * Read only service samples explicitly attributed to one owned deployment.
 * Old samples and probes whose remote release could not be verified stay out.
 */
export async function deploymentServiceMetrics(
  userId: string,
  deploymentId: string,
  hours = 24
): Promise<DeploymentServiceMetrics> {
  const db = await getDb();
  const deployment = await db
    .select({
      id: schema.deployments.id,
      projectId: schema.deployments.projectId,
      projectSlug: schema.projects.slug,
    })
    .from(schema.deployments)
    .innerJoin(schema.projects, eq(schema.projects.id, schema.deployments.projectId))
    .where(and(eq(schema.deployments.id, deploymentId), eq(schema.projects.userId, userId)))
    .limit(1)
    .get();
  if (!deployment) throw notFound("Deployment not found");

  const now = new Date();
  const since = new Date(now.getTime() - hours * 3_600_000);
  const rows = await db
    .select({
      at: schema.projectSamples.at,
      memMb: schema.projectSamples.memMb,
      cpuPercent: schema.projectSamples.cpuPercent,
    })
    .from(schema.projectSamples)
    .where(and(
      eq(schema.projectSamples.projectId, deployment.projectId),
      eq(schema.projectSamples.deploymentId, deployment.id),
      gte(schema.projectSamples.at, since),
      lte(schema.projectSamples.at, now),
    ))
    .orderBy(asc(schema.projectSamples.at));

  let memPeakMb: number | null = null;
  let cpuPeakPercent: number | null = null;
  for (const row of rows) {
    if (row.memMb !== null) memPeakMb = memPeakMb === null ? row.memMb : Math.max(memPeakMb, row.memMb);
    if (row.cpuPercent !== null) cpuPeakPercent = cpuPeakPercent === null ? row.cpuPercent : Math.max(cpuPeakPercent, row.cpuPercent);
  }

  return {
    deploymentId: deployment.id,
    projectId: deployment.projectId,
    projectSlug: deployment.projectSlug,
    hours,
    sampleCount: rows.length,
    memPeakMb,
    cpuPeakPercent,
    points: rows.map((row) => ({ at: row.at.getTime(), memMb: row.memMb, cpuPercent: row.cpuPercent })),
  };
}

export type ProjectUsageSeriesPoint = {
  at: number;
  memMb: number | null;
  cpuPercent: number | null;
  restarts: number | null;
};

export type ServerUsageSeriesPoint = {
  at: number;
  cpuLoad: number | null;
  cpus: number | null;
  memUsedMb: number | null;
  memTotalMb: number | null;
  diskUsedMb: number | null;
  diskTotalMb: number | null;
};

export type ProjectUsageSeries = {
  project: {
    id: string;
    slug: string;
    serverId: string;
    alertCpuPct: number;
    alertMemPct: number;
    alertDiskPct: number;
  };
  projectSamples: ProjectUsageSeriesPoint[];
  serverSamples: ServerUsageSeriesPoint[];
};

/** Read the stored service samples and shared-server resource samples for one readable project. */
export async function projectUsageSeries(
  userId: string,
  projectId: string,
  since: Date,
  until: Date
): Promise<ProjectUsageSeries> {
  const project = await getReadableProject(userId, projectId);
  const db = await getDb();
  const projectRows = await db
    .select({
      at: schema.projectSamples.at,
      memMb: schema.projectSamples.memMb,
      cpuPercent: schema.projectSamples.cpuPercent,
      restarts: schema.projectSamples.restarts,
    })
    .from(schema.projectSamples)
    .where(and(
      eq(schema.projectSamples.projectId, project.id),
      gte(schema.projectSamples.at, since),
      lte(schema.projectSamples.at, until),
    ))
    .orderBy(asc(schema.projectSamples.at));
  const serverRows = await db
    .select({
      at: schema.usageSamples.at,
      cpuLoad: schema.usageSamples.cpuLoad,
      cpus: schema.usageSamples.cpus,
      memUsedMb: schema.usageSamples.memUsedMb,
      memTotalMb: schema.usageSamples.memTotalMb,
      diskUsedMb: schema.usageSamples.diskUsedMb,
      diskTotalMb: schema.usageSamples.diskTotalMb,
    })
    .from(schema.usageSamples)
    .where(and(
      eq(schema.usageSamples.serverId, project.serverId),
      gte(schema.usageSamples.at, since),
      lte(schema.usageSamples.at, until),
    ))
    .orderBy(asc(schema.usageSamples.at));

  return {
    project: {
      id: project.id,
      slug: project.slug,
      serverId: project.serverId,
      alertCpuPct: project.alertCpuPct,
      alertMemPct: project.alertMemPct,
      alertDiskPct: project.alertDiskPct,
    },
    projectSamples: projectRows.map((row) => ({
      at: row.at.getTime(),
      memMb: row.memMb,
      cpuPercent: row.cpuPercent,
      restarts: row.restarts,
    })),
    serverSamples: serverRows.map((row) => ({
      at: row.at.getTime(),
      cpuLoad: row.cpuLoad,
      cpus: row.cpus,
      memUsedMb: row.memUsedMb,
      memTotalMb: row.memTotalMb,
      diskUsedMb: row.diskUsedMb,
      diskTotalMb: row.diskTotalMb,
    })),
  };
}

// ------------------------------------------------------------ resource overview

export type OverviewUsage = {
  at: number;
  cpuLoad: number | null;
  cpus: number | null;
  memUsedMb: number | null;
  memTotalMb: number | null;
  diskUsedMb: number | null;
  diskTotalMb: number | null;
};

export type OverviewDeployment = {
  id: string;
  state: DeployState;
  branch: string;
  sha: string | null;
  createdAt: number;
  finishedAt: number | null;
};

export type OverviewProject = {
  id: string;
  serverId: string;
  slug: string;
  name: string;
  monitor: "unknown" | "up" | "down";
  monitorSince: number | null;
  /** When the newest retained service sample was taken, or null when none is retained. */
  sampledAt: number | null;
  memNow: number | null;
  memPeak: number | null;
  cpuNow: number | null;
  cpuPeak: number | null;
  restarts: number | null;
  /** The production deployment Egg marks current, from deployment records. */
  current: OverviewDeployment | null;
};

export type OverviewServer = {
  serverId: string;
  /** The worker's newest retained sample of the whole container, or null when none is retained. */
  latest: OverviewUsage | null;
  projects: OverviewProject[];
};

/**
 * The newest retained measurements of everything the person runs, from the
 * worker's samples and deployment records. Peaks use the requested window;
 * current readings use each project's newest retained sample. Nothing here
 * opens an SSH session, and missing samples report null rather than a guess.
 */
export async function resourceOverview(userId: string, hours = 24): Promise<OverviewServer[]> {
  const db = await getDb();
  const servers = await listServers(userId);
  const rows = await projectResources(userId, hours);

  const latestProjectSamples = new Map<
    string,
    { at: number; memMb: number | null; cpuPercent: number | null; restarts: number | null }
  >();
  if (rows.length > 0) {
    const newest = db
      .select({
        projectId: schema.projectSamples.projectId,
        // Not "at": the join below would name it without the subquery, and SQLite calls that ambiguous.
        at: max(schema.projectSamples.at).as("newest_at"),
      })
      .from(schema.projectSamples)
      .where(inArray(schema.projectSamples.projectId, rows.map((r) => r.id)))
      .groupBy(schema.projectSamples.projectId)
      .as("newest_project_sample");
    const samples = await db
      .select({
        projectId: schema.projectSamples.projectId,
        at: schema.projectSamples.at,
        memMb: schema.projectSamples.memMb,
        cpuPercent: schema.projectSamples.cpuPercent,
        restarts: schema.projectSamples.restarts,
      })
      .from(schema.projectSamples)
      .innerJoin(
        newest,
        and(
          eq(schema.projectSamples.projectId, newest.projectId),
          eq(schema.projectSamples.at, newest.at)
        )
      )
      .orderBy(asc(schema.projectSamples.projectId), desc(schema.projectSamples.id));
    for (const sample of samples) {
      if (latestProjectSamples.has(sample.projectId)) continue;
      latestProjectSamples.set(sample.projectId, {
        at: sample.at.getTime(),
        memMb: sample.memMb,
        cpuPercent: sample.cpuPercent,
        restarts: sample.restarts,
      });
    }
  }

  const latest = new Map<string, OverviewUsage | null>();
  for (const s of servers) {
    const row = await db
      .select()
      .from(schema.usageSamples)
      .where(eq(schema.usageSamples.serverId, s.id))
      .orderBy(desc(schema.usageSamples.at))
      .limit(1)
      .get();
    latest.set(
      s.id,
      row
        ? {
            at: row.at.getTime(),
            cpuLoad: row.cpuLoad,
            cpus: row.cpus,
            memUsedMb: row.memUsedMb,
            memTotalMb: row.memTotalMb,
            diskUsedMb: row.diskUsedMb,
            diskTotalMb: row.diskTotalMb,
          }
        : null
    );
  }

  // The current production release per project. Keep the newest if bad or
  // legacy data ever leaves more than one row marked current.
  const currents = new Map<string, OverviewDeployment>();
  if (rows.length > 0) {
    const found = await db
      .select({
        projectId: schema.deployments.projectId,
        id: schema.deployments.id,
        state: schema.deployments.state,
        branch: schema.deployments.branch,
        sha: schema.deployments.commitSha,
        createdAt: schema.deployments.createdAt,
        finishedAt: schema.deployments.finishedAt,
      })
      .from(schema.deployments)
      .where(
        and(
          inArray(
            schema.deployments.projectId,
            rows.map((r) => r.id)
          ),
          eq(schema.deployments.env, "production"),
          eq(schema.deployments.isCurrent, true)
        )
      )
      .orderBy(desc(schema.deployments.createdAt), desc(schema.deployments.id));
    for (const d of found) {
      if (currents.has(d.projectId)) continue;
      currents.set(d.projectId, {
        id: d.id,
        state: d.state,
        branch: d.branch,
        sha: d.sha,
        createdAt: d.createdAt.getTime(),
        finishedAt: d.finishedAt ? d.finishedAt.getTime() : null,
      });
    }
  }

  const byServer = new Map<string, OverviewProject[]>();
  for (const r of rows) {
    const list = byServer.get(r.serverId) ?? [];
    const latestSample = latestProjectSamples.get(r.id);
    list.push({
      id: r.id,
      serverId: r.serverId,
      slug: r.slug,
      name: r.name,
      monitor: r.monitor,
      monitorSince: r.monitorSince,
      sampledAt: latestSample?.at ?? null,
      memNow: latestSample?.memMb ?? null,
      memPeak: r.memPeak,
      cpuNow: latestSample?.cpuPercent ?? null,
      cpuPeak: r.cpuPeak,
      restarts: latestSample?.restarts ?? null,
      current: currents.get(r.id) ?? null,
    });
    byServer.set(r.serverId, list);
  }

  return servers.map((s) => ({
    serverId: s.id,
    latest: latest.get(s.id) ?? null,
    projects: byServer.get(s.id) ?? [],
  }));
}
