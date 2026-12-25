import { and, desc, eq, inArray } from "drizzle-orm";
import { config } from "@/server/config";
import { getDb, schema } from "@/server/db";
import { serverDiscriminator, unitName } from "@/server/deploy/layout";
import { HttpError, notFound } from "@/server/http";
import { repoNameOf } from "@/server/adoption";
import { getProjectForUser, listProjects } from "@/server/projects";
import { deploymentViews } from "@/server/queries";
import { rateLimiter } from "@/server/rate-limit";
import { getServerForUser, withServerSession, type ServerRow } from "@/server/servers";
import { AdoptionParseError, adoptionScript, parseAdoption, type AdoptionRaw } from "@/server/ssh/adoption-probe";
import { SshError, type NestSession } from "@/server/ssh/connection";

/**
 * Read-only support for the guided import screen. The import itself is in adoption-import.ts, which
 * checks everything again; nothing here changes the container or the database.
 */

export type ImportProject = {
  id: string;
  slug: string;
  name: string;
  repo: string | null;
  port: number;
  productionBranch: string;
  /** Why this project cannot take over a running app, or null when it can. */
  blocked: string | null;
};

type ProjectFacts = Pick<
  typeof schema.projects.$inferSelect,
  "workloadKind" | "deploymentMode" | "runtime" | "repoFullName" | "repoUrl"
>;

/** The refusals of planImport and confirmImport that depend only on the project, said before any work is done. */
export function importBlocker(project: ProjectFacts, hasProduction: boolean): string | null {
  if (hasProduction) return "Already has a production release in Egg.";
  if (project.workloadKind === "worker") return "Background workers cannot be imported.";
  if (project.deploymentMode !== "native") return "Docker and Compose projects cannot be imported.";
  if (project.runtime === "python") return "Python apps cannot be imported, because their virtual environment cannot be copied safely.";
  if (!repoNameOf(project.repoFullName || project.repoUrl)) return "Only GitHub repositories can be imported.";
  return null;
}

/** The owner's projects on this server, and whether each can take over a running app. */
export async function listImportProjects(userId: string, serverId: string): Promise<ImportProject[]> {
  const server = await getServerForUser(userId, serverId);
  const rows = (await listProjects(userId)).filter((project) => project.serverId === server.id);
  if (rows.length === 0) return [];
  const db = await getDb();
  const live = await db
    .select({ projectId: schema.deployments.projectId })
    .from(schema.deployments)
    .where(and(inArray(schema.deployments.projectId, rows.map((row) => row.id)), eq(schema.deployments.isCurrent, true)));
  const withProduction = new Set(live.map((row) => row.projectId));
  return rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    repo: repoNameOf(row.repoFullName || row.repoUrl),
    port: row.port,
    productionBranch: row.productionBranch,
    blocked: importBlocker(row, withProduction.has(row.id)),
  }));
}

export type ImportPreview = {
  id: string;
  branch: string;
  sha: string | null;
  port: number;
  state: "ready" | "working" | "failed";
};

const WORKING = new Set(["queued", "building", "deploying"]);

/** The newest preview of each branch, as the import screen needs it. */
export async function listImportPreviews(userId: string, projectId: string): Promise<ImportPreview[]> {
  const project = await getProjectForUser(userId, projectId);
  const seen = new Set<string>();
  const previews: ImportPreview[] = [];
  for (const dep of await deploymentViews(userId, { projectId, limit: 100 })) {
    if (dep.env !== "preview" || dep.cleanedUp || seen.has(dep.branch)) continue;
    seen.add(dep.branch);
    // The same test planImport makes: a known commit, on a port of its own.
    const usable = dep.rawState === "ready" && dep.sha !== null && dep.port !== project.port;
    previews.push({
      id: dep.id,
      branch: dep.branch,
      sha: dep.sha,
      port: dep.port,
      state: usable ? "ready" : WORKING.has(dep.rawState) ? "working" : "failed",
    });
  }
  return previews;
}

export type RunningService = {
  unit: string;
  running: boolean;
  /** Relative to the home folder. */
  folder: string;
};

export type RunningApp = {
  services: RunningService[];
  /** Whether anything listens on the project's port. Null when the container could not say. */
  portInUse: boolean | null;
};

/** Pure: the services Egg did not create that run from a checkout of the project's repository. */
export function runningAppFrom(raw: AdoptionRaw, port: number): RunningApp {
  return {
    services: raw.units
      .filter((unit) => unit.sameRepo && !unit.inTarget && !unit.name.startsWith("egg-"))
      .map((unit) => ({ unit: unit.name, running: unit.active === "active", folder: unit.cwd }))
      .sort((a, b) => Number(b.running) - Number(a.running) || a.unit.localeCompare(b.unit)),
    portInUse: raw.portsSource === "none" ? null : raw.ports.some((listener) => listener.port === port),
  };
}

type RunSession = <T>(server: ServerRow, work: (session: NestSession) => Promise<T>) => Promise<T>;

/** Look on the container for a service that runs this project's repository. Read only. */
export async function findRunningApp(
  userId: string,
  projectId: string,
  run: RunSession = withServerSession
): Promise<RunningApp> {
  const project = await getProjectForUser(userId, projectId);
  const repo = repoNameOf(project.repoFullName || project.repoUrl);
  if (!repo) throw new HttpError(409, "Only GitHub repositories can be imported.", "import_unsupported");
  const budget = rateLimiter().check(`adoption-find:${userId}`, 20, 60_000);
  if (!budget.allowed) {
    throw new HttpError(429, "Too many searches. Try again in a minute.", "rate_limited", { "Retry-After": String(budget.retryAfterSeconds) });
  }
  const server = await getServerForUser(userId, project.serverId);
  const script = adoptionScript({
    unitDir: config().UNIT_DIR,
    slug: project.slug,
    unit: unitName(project.slug, undefined, serverDiscriminator(server.id)),
    port: project.port,
    repo,
  });
  try {
    const stdout = await run(server, async (session) => (await session.script(script, { timeoutMs: 60_000 })).stdout);
    return runningAppFrom(parseAdoption(stdout), project.port);
  } catch (err) {
    if (err instanceof SshError) {
      throw new HttpError(err.kind === "timeout" ? 504 : 502, err.message.replace(/\.$/, ""), "upstream");
    }
    if (err instanceof AdoptionParseError) throw new HttpError(502, err.message.replace(/\.$/, ""), "upstream");
    throw err;
  }
}

export type ImportPlanStatus = { state: string; error: string | null; expiresAt: string };

/** Where one import stands, so the screen can tell the truth after a dropped connection or a failed switch. */
export async function importPlanStatus(userId: string, projectId: string, planId: string): Promise<ImportPlanStatus> {
  await getProjectForUser(userId, projectId);
  const db = await getDb();
  const row = await db
    .select({ state: schema.adoptionPlans.state, error: schema.adoptionPlans.error, expiresAt: schema.adoptionPlans.expiresAt })
    .from(schema.adoptionPlans)
    .where(and(eq(schema.adoptionPlans.id, planId), eq(schema.adoptionPlans.userId, userId), eq(schema.adoptionPlans.projectId, projectId)))
    .get();
  if (!row) throw notFound("Import plan not found");
  return { state: row.state, error: row.error, expiresAt: row.expiresAt.toISOString() };
}

/** True while a switch holds this project, including one that stopped half way. */
export async function importIsExecuting(userId: string, projectId: string): Promise<boolean> {
  await getProjectForUser(userId, projectId);
  const db = await getDb();
  const row = await db
    .select({ id: schema.adoptionPlans.id })
    .from(schema.adoptionPlans)
    .where(and(eq(schema.adoptionPlans.projectId, projectId), eq(schema.adoptionPlans.state, "executing")))
    .orderBy(desc(schema.adoptionPlans.createdAt))
    .get();
  return Boolean(row);
}
