import { z } from "zod";
import type { Principal } from "@/server/api-tokens";
import { BUILD_LOCATIONS, DEPLOY_STATES, RUNTIMES, WORKLOAD_KINDS, DEPLOYMENT_MODES } from "@/server/db/schema";
import { HttpError, notFound } from "@/server/http";
import {
  deploymentView,
  deploymentViews,
  domainViews,
  projectViews,
  type DeploymentView,
  type ProjectView,
} from "@/server/queries";

/**
 * The public shapes of projects, deployments, domains and usage, and the
 * functions that turn the dashboard's read models into them. Only the fields
 * named here ever leave the server.
 */

const iso = z.string().describe("ISO 8601 time, UTC.");

/**
 * Opaque cursor for the list endpoints whose rows are already loaded in a
 * stable order. The prefix keeps a cursor from one endpoint from being passed
 * to another: those use their own, differently shaped cursors.
 */
const LIST_CURSOR_PREFIX = "v1:";

/** Name a place in a list by the identity of its rows, never by an offset. */
export function encodeListCursor(key: string): string {
  return LIST_CURSOR_PREFIX + Buffer.from(key, "utf8").toString("base64url");
}

/** Accept only a cursor this helper made, or null for a malformed one. */
export function decodeListCursor(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.startsWith(LIST_CURSOR_PREFIX)) return null;
  const encoded = raw.slice(LIST_CURSOR_PREFIX.length);
  if (!encoded || encoded.length > 600 || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const key = Buffer.from(encoded, "base64url").toString("utf8");
  if (!key || key.length > 400 || encodeListCursor(key) !== raw) return null;
  return key;
}

/** The generic page fields every paginated list endpoint returns. */
export type ListPage<T> = { items: T[]; total: number; nextCursor: string | null };

/**
 * One page of rows that are already in a stable order. The cursor names the
 * last row of the previous page and the row after it by their identity, so
 * inserting or removing rows cannot shift what comes next: no row is repeated or
 * skipped, even when the last row shown is the one removed.
 * `keyOf` must be unique within the list and hold no line break.
 */
export function paginateList<T>(
  rows: T[],
  options: { limit: number; cursor?: string | null },
  keyOf: (row: T) => string
): ListPage<T> {
  const key = options.cursor ? decodeListCursor(options.cursor) : null;
  if (options.cursor && key === null) throw new HttpError(400, "That cursor is not valid.", "bad_cursor");
  let start = 0;
  if (key !== null) {
    const [last, next] = key.split("\n");
    const at = rows.findIndex((row) => keyOf(row) === last);
    start = at >= 0 ? at + 1 : rows.findIndex((row) => keyOf(row) === next);
    if (start < 0) throw new HttpError(400, "That cursor is not valid.", "bad_cursor");
  }
  const end = start + options.limit;
  const items = rows.slice(start, end);
  return {
    items,
    total: rows.length,
    nextCursor: end < rows.length ? encodeListCursor(`${keyOf(rows[end - 1])}\n${keyOf(rows[end])}`) : null,
  };
}

export const deploymentSchema = z
  .object({
    id: z.string(),
    projectId: z.string(),
    projectSlug: z.string(),
    env: z.enum(["production", "preview"]).describe("Production for the project's production branch, preview for any other."),
    state: z.enum(DEPLOY_STATES),
    source: z.string().describe("What started it: manual, webhook, hook, redeploy, rollback or archive."),
    branch: z.string(),
    sha: z.string().nullable().describe("Full commit SHA, once known."),
    commit: z.string().nullable().describe("Commit message."),
    pr: z.number().int().nullable().describe("Pull request number for previews built from one."),
    author: z.string().nullable(),
    isCurrent: z.boolean().describe("True when this release is the one serving traffic."),
    cleanedUp: z.boolean().describe("True when the release was removed from the server, so it cannot be rolled back to."),
    error: z.string().nullable().describe("Why it failed or was canceled."),
    createdAt: iso,
    durationMs: z.number().int().nullable().describe("Build time. Null while running or if it never started."),
  })
  .meta({ id: "Deployment" });
export type PublicDeployment = z.infer<typeof deploymentSchema>;

export const deploymentSummarySchema = deploymentSchema
  .pick({ id: true, env: true, state: true, branch: true, sha: true, commit: true, author: true, createdAt: true, durationMs: true })
  .meta({ id: "DeploymentSummary" });

export const projectSchema = z
  .object({
    id: z.string(),
    slug: z.string(),
    name: z.string(),
    repo: z.string().nullable().describe("GitHub repository as owner/name."),
    branch: z.string().describe("The production branch."),
    runtime: z.enum(RUNTIMES),
    port: z.number().int().nullable(),
    listenPort: z.number().int().nullable(),
    workloadKind: z.enum(WORKLOAD_KINDS),
    deploymentMode: z.enum(DEPLOYMENT_MODES),
    prebuiltImage: z.string().nullable().describe("Registry image used directly by a Compose project, or null when source comes from a repository."),
    dockerTargetStage: z.string().nullable().describe("Build stage the image ends at, or null for the last stage. Dockerfile projects only."),
    watchPathsInclude: z.array(z.string()).describe("Glob path patterns a push must touch before an auto-deploy runs. Empty matches every path."),
    watchPathsExclude: z.array(z.string()).describe("Glob path patterns that never count towards an auto-deploy, even when an include pattern matched."),
    buildArgNames: z.array(z.string()).describe("Names of the project's Docker build arguments, sorted. The values are sealed and never returned."),
    startCommand: z.string().nullable(),
    releaseCommand: z.string().nullable().describe("Shell line run once per production deploy before the new release goes live, or null for none."),
    healthPath: z.string().nullable(),
    healthTimeoutSeconds: z.number().int().describe("Seconds one health check request may take."),
    healthIntervalSeconds: z.number().int().nullable().describe("Seconds between checks of the running app, or null for the server's schedule."),
    healthDeployIntervalSeconds: z.number().int().describe("Seconds between tries while a new release starts."),
    healthDeployWaitSeconds: z.number().int().describe("Seconds a new release may take to answer before the deploy fails."),
    failuresBeforeDown: z.number().int().describe("Failed checks in a row before the app counts as down."),
    stoppedAt: iso.nullable().describe("When the app was stopped on purpose, or null while it is meant to run. A stopped app is not monitored."),
    autoDeploy: z.boolean(),
    buildLocation: z.enum(BUILD_LOCATIONS).describe("Where builds run: container (on your Nest container, under a memory and CPU cap) or github (in your own GitHub Actions workflow)."),
    serverId: z.string(),
    monitor: z.enum(["unknown", "up", "down"]).describe("Result of the last uptime check."),
    state: z.enum(DEPLOY_STATES).nullable().describe("State of the latest deployment, or null if never deployed."),
    latestDeployment: deploymentSummarySchema.nullable(),
  })
  .meta({ id: "Project" });
export type PublicProject = z.infer<typeof projectSchema>;

export const domainSchema = z
  .object({
    id: z.string(),
    domain: z.string(),
    status: z.enum(["pending", "valid", "invalid"]),
    port: z.number().int(),
    projectId: z.string().nullable(),
    projectName: z.string().nullable(),
    serverId: z.string(),
    cname: z.string().nullable().describe("The CNAME target to point the domain at, or null for built-in domains."),
  })
  .meta({ id: "Domain" });

export const usageSchema = z
  .object({
    serverId: z.string(),
    cpuLoad: z.number().nullable().describe("Measured: the 1-minute load average as the container itself reports it."),
    cpus: z.number().int().nullable().describe("Measured: the CPU count the container reports."),
    memUsedMb: z.number().nullable().describe("Measured: memory in use as reported inside the container."),
    memTotalMb: z.number().nullable().describe("Measured: total memory as reported inside the container."),
    diskUsedMb: z.number().nullable().describe("Measured: disk used by the container's home filesystem."),
    diskTotalMb: z.number().nullable().describe("Measured: total size of the container's home filesystem."),
    checkedAt: iso,
  })
  .meta({ id: "Usage" });

export function toDeployment(v: DeploymentView): PublicDeployment {
  return {
    id: v.id,
    projectId: v.projectId,
    projectSlug: v.projectSlug,
    env: v.env,
    state: v.rawState as PublicDeployment["state"],
    source: v.source,
    branch: v.branch,
    sha: v.sha,
    commit: v.commit,
    pr: v.pr,
    author: v.author,
    isCurrent: v.isCurrent,
    cleanedUp: v.cleanedUp,
    error: v.error,
    createdAt: v.createdAt,
    durationMs: v.durationMs,
  };
}

export function toProject(v: ProjectView, latest: DeploymentView | null): PublicProject {
  // Not exposed: deploy hook, analytics key, notification and status page settings,
  // the Nest username and the domain names (those need the domains:read scope).
  return {
    id: v.id,
    slug: v.slug,
    name: v.name,
    repo: v.repo,
    branch: v.branch,
    runtime: v.runtime as PublicProject["runtime"],
    port: v.listenPort,
    listenPort: v.listenPort,
    workloadKind: v.workloadKind,
    deploymentMode: v.deploymentMode,
    prebuiltImage: v.prebuiltImage,
    dockerTargetStage: v.dockerTargetStage,
    watchPathsInclude: v.watchPathsInclude,
    watchPathsExclude: v.watchPathsExclude,
    buildArgNames: v.buildArgNames,
    startCommand: v.startCommand,
    releaseCommand: v.releaseCommand,
    healthPath: v.workloadKind === "worker" ? null : v.healthPath,
    healthTimeoutSeconds: v.healthTimeoutSeconds,
    healthIntervalSeconds: v.healthIntervalSeconds,
    healthDeployIntervalSeconds: v.healthDeployIntervalSeconds,
    healthDeployWaitSeconds: v.healthDeployWaitSeconds,
    failuresBeforeDown: v.failuresBeforeDown,
    stoppedAt: v.stoppedAt,
    autoDeploy: v.autoDeploy,
    buildLocation: v.buildLocation,
    serverId: v.serverId,
    monitor: v.monitor,
    state: latest ? (latest.rawState as PublicDeployment["state"]) : null,
    latestDeployment: latest
      ? {
          id: latest.id,
          env: latest.env,
          state: latest.rawState as PublicDeployment["state"],
          branch: latest.branch,
          sha: latest.sha,
          commit: latest.commit,
          author: latest.author,
          createdAt: latest.createdAt,
          durationMs: latest.durationMs,
        }
      : null,
  };
}

export async function latestFor(userId: string, v: ProjectView): Promise<DeploymentView | null> {
  if (!v.latestDeploymentId) return null;
  const [d] = await deploymentViews(userId, { projectId: v.id, limit: 1 });
  return d ?? null;
}

/** One of the principal's projects in its public shape, or 404. */
export async function publicProjectFor(p: Principal, projectId: string): Promise<PublicProject> {
  const view = (await projectViews(p.userId)).find((v) => v.id === projectId);
  if (!view) throw notFound("Project not found");
  return toProject(view, await latestFor(p.userId, view));
}

export async function requireView(p: Principal, deploymentId: string) {
  return (await deploymentView(p.userId, deploymentId)).deployment;
}

/** One of the principal's domains in its public shape, or 404. */
export async function publicDomainFor(p: Principal, domainId: string) {
  const row = (await domainViews(p.userId)).find((d) => d.id === domainId);
  if (!row) throw notFound("Domain not found");
  return {
    id: row.id,
    domain: row.domain,
    status: row.status,
    port: row.port,
    projectId: row.projectId,
    projectName: row.projectName,
    serverId: row.serverId,
    cname: row.cname,
  };
}
