import { and, eq } from "drizzle-orm";
import { audit } from "@/server/audit";
import { captureCrashFromJournalLines } from "@/server/crash-events";
import { getDb, schema } from "@/server/db";
import { appStoppedError } from "@/server/deploy/app-state";
import { DEFAULT_UNIT_DIR, serverDiscriminator, unitName } from "@/server/deploy/layout";
import { config } from "@/server/config";
import { LOGS_AROUND_SPLIT, logsAround, removePreview, removeProject, resumeUnit, runtimeLogs } from "@/server/deploy/remote";
import { journalSince, type LogLevel, type LogRange } from "@/lib/log-filter";
import { decodeLogCursor, pageLogLines } from "@/lib/log-page";
import { capExport, EXPORT_LINE_CAP } from "@/lib/log-export";
import { HttpError } from "@/server/http";
import { removeUnits } from "@/server/deploy/jobs-remote";
import { jobUnitNames } from "@/server/scheduled-jobs";
import { getProjectForUser, getReadableProject } from "@/server/projects";
import { requireProjectRole } from "@/server/project-roles";
import { getServerForUser, withServerSession } from "@/server/servers";
import { SshError } from "@/server/ssh/connection";
import { probeSession, type NestProbe } from "@/server/ssh/probe";

function logsUpstreamError(err: SshError): HttpError {
  switch (err.kind) {
    case "timeout":
      return new HttpError(
        504,
        "Timed out reading the logs. Your container may be stopped or starting; try again in a minute.",
        "upstream"
      );
    case "auth":
      return new HttpError(502, "Nest rejected the server's key, so the logs could not be read.", "upstream");
    case "host-key":
      return new HttpError(
        502,
        "The server's host key changed, so the logs were not read. Reconnect the server if you expected this.",
        "upstream"
      );
    default:
      return new HttpError(502, "Could not reach your container to read the logs. Try again in a minute.", "upstream");
  }
}

/** What journalctl printed, line by line. Its notice for an empty range is not a log line. */
function outputLines(stdout: string): string[] {
  return stdout.split(/\r?\n/).filter((line) => line.length > 0 && line !== "-- No entries --");
}

/** Live output of the production service, read from journald over SSH. */
export async function fetchRuntimeLogs(
  userId: string,
  projectId: string,
  lines = 200,
  search = "",
  filter: { range?: LogRange; level?: LogLevel } = {}
) {
  return (await fetchRuntimeLogPage(userId, projectId, lines, search, filter)).lines;
}

/**
 * The same read as `fetchRuntimeLogs`, plus `older`: a cursor for the lines
 * before these (null when the journal has none). Passing `before` (a cursor from
 * an earlier answer) reads the page that ends where that cursor starts. A cursor
 * that is not valid is a 400.
 */
export async function fetchRuntimeLogPage(
  userId: string,
  projectId: string,
  lines = 200,
  search = "",
  filter: { range?: LogRange; level?: LogLevel; before?: string | null } = {}
): Promise<{ lines: string[]; older: string | null }> {
  const cursor = filter.before ? decodeLogCursor(filter.before) : null;
  if (filter.before && !cursor) throw new HttpError(400, "That cursor is not valid.", "bad_cursor");
  const project = await getReadableProject(userId, projectId);
  const server = await getServerForUser(project.userId, project.serverId);
  const q = search.trim().toLowerCase().slice(0, 200);
  // A search looks through the largest window the server will hand over, so
  // matches are not limited to the few lines the page already shows.
  // The level filter reads the same wide window, so the lines it keeps are not
  // limited to the warnings among the newest few.
  const level = filter.level ?? "all";
  const window = q || level !== "all" ? 1000 : lines;
  // The lines of the cursor's second that were already shown are read again and dropped. They come on top
  // of the page: inside its limit, a second with more lines than one page would look like the end of the journal.
  const page = Math.max(1, Math.min(window, 1000));
  const skip = cursor?.skip ?? 0;
  const since = filter.range ? journalSince(filter.range) : undefined;
  let res;
  try {
    res = await withServerSession(server, (s) =>
      s.script(runtimeLogs(unitName(project.slug, undefined, serverDiscriminator(server.id)), page, since, cursor ? cursor.at + 1 : undefined, skip), {
        timeoutMs: 30_000,
      })
    );
  } catch (err) {
    // An SSH failure is the container's side, not ours: say so plainly and
    // keep the raw socket detail out of the message.
    if (err instanceof SshError) throw logsUpstreamError(err);
    throw err;
  }
  if (res.code !== 0) {
    throw new HttpError(502, "Could not read the logs from your container.", "upstream");
  }
  const journalLines = outputLines(res.stdout);
  // Journal reads are also where crashes surface; keep a durable snapshot when
  // one is in this window. The capture never throws and adds only a small write.
  await captureCrashFromJournalLines(project.id, journalLines);
  return pageLogLines(journalLines, { lines, asked: page + skip, q, level, cursor });
}

/**
 * Read service journal lines around a timestamp, in journal order. When the window holds more than
 * `lines`, the ones nearest the moment are kept and `truncated` is true.
 */
export async function fetchRuntimeLogContext(
  userId: string,
  projectId: string,
  at: number,
  beforeSeconds = 60,
  afterSeconds = 60,
  lines = 200,
): Promise<{ lines: string[]; truncated: boolean }> {
  const project = await getReadableProject(userId, projectId);
  const server = await getServerForUser(project.userId, project.serverId);
  const limit = Math.max(1, Math.min(lines, 200));
  const unit = unitName(project.slug, undefined, serverDiscriminator(server.id));
  const since = Math.max(0, at - beforeSeconds * 1000);
  let res;
  try {
    // One line more than fits on each side, so a cut is noticed.
    res = await withServerSession(server, (s) =>
      s.script(logsAround(unit, limit + 1, since, at, at + afterSeconds * 1000), { timeoutMs: 30_000 }),
    );
  } catch (err) {
    if (err instanceof SshError) throw logsUpstreamError(err);
    throw err;
  }
  if (res.code !== 0) throw new HttpError(502, "Could not read the logs from your container.", "upstream");
  const output = outputLines(res.stdout);
  const split = output.indexOf(LOGS_AROUND_SPLIT);
  if (split < 0) throw new HttpError(502, "Could not read the logs from your container.", "upstream");
  const before = output.slice(0, split);
  const after = output.slice(split + 1);
  // Half on each side, and what one side does not use goes to the other.
  const keepBefore = Math.min(before.length, Math.max(Math.ceil(limit / 2), limit - after.length));
  const keepAfter = Math.min(after.length, limit - keepBefore);
  return {
    lines: [...before.slice(before.length - keepBefore), ...after.slice(0, keepAfter)],
    truncated: before.length + after.length > keepBefore + keepAfter,
  };
}

/** Pages read per export. At 1,000 lines a page this covers the 10,000-line cap even with some filtering. */
const EXPORT_MAX_PAGES = 20;

/**
 * The newest lines for an export. Pages are read from newer to older and then
 * put back in order. Stops when the cap is full, when the journal has no older
 * lines, or at the page limit. `truncated` is true when lines were left out.
 * Every page is a separate SSH read, so the route limits how often this runs.
 */
export async function exportRuntimeLogs(
  userId: string,
  projectId: string,
  filter: { range?: LogRange; level?: LogLevel; search?: string; max?: number } = {}
): Promise<{ lines: string[]; truncated: boolean }> {
  const max = filter.max ?? EXPORT_LINE_CAP;
  const pages: string[][] = [];
  let count = 0;
  let before: string | null = null;
  let moreOlder = false;
  for (let page = 0; page < EXPORT_MAX_PAGES; page++) {
    const res = await fetchRuntimeLogPage(userId, projectId, 1000, filter.search ?? "", {
      range: filter.range,
      level: filter.level,
      before,
    });
    pages.unshift(res.lines);
    count += res.lines.length;
    if (!res.older) break;
    before = res.older;
    if (count > max) {
      moreOlder = true;
      break;
    }
    if (page === EXPORT_MAX_PAGES - 1) moreOlder = true;
  }
  const capped = capExport(pages.flat(), max);
  return { lines: capped.lines, truncated: capped.truncated || moreOlder };
}

/** Restart the production service without building anything. */
export async function restartService(userId: string, projectId: string) {
  await requireProjectRole(userId, projectId, "owner");
  const project = await getReadableProject(userId, projectId);
  // A restart would bring a stopped app up. Only Start does that.
  if (project.stoppedAt) throw appStoppedError();
  const server = await getServerForUser(project.userId, project.serverId);
  const res = await withServerSession(server, (s) =>
    s.script(resumeUnit(unitName(project.slug, undefined, serverDiscriminator(server.id))), { timeoutMs: 30_000 })
  );
  if (res.code !== 0) {
    throw new HttpError(502, "Could not restart the service. It may not be deployed yet.", "upstream");
  }
  const db = await getDb();
  const deployment = await db
    .select({ id: schema.deployments.id })
    .from(schema.deployments)
    .where(and(eq(schema.deployments.projectId, project.id), eq(schema.deployments.isCurrent, true)))
    .get();
  await audit(userId, "project.restart", project.id, deployment ? { deploymentId: deployment.id } : undefined);
}

export type Usage = {
  cpuLoad: number | null;
  cpus: number | null;
  memUsedMb: number | null;
  memTotalMb: number | null;
  diskUsedMb: number | null;
  diskTotalMb: number | null;
  checkedAt: string;
};

export function usageFromProbe(p: NestProbe, at = new Date()): Usage {
  return {
    cpuLoad: p.load1,
    cpus: p.cpus,
    memUsedMb: p.memUsedMb,
    memTotalMb: p.memTotalMb,
    diskUsedMb: p.diskUsedMb,
    diskTotalMb: p.diskTotalMb,
    checkedAt: at.toISOString(),
  };
}

/** Read fresh numbers from the container and remember them. */
export async function fetchUsage(userId: string, serverId: string): Promise<Usage> {
  const server = await getServerForUser(userId, serverId);
  const probe = await withServerSession(server, probeSession);
  const db = await getDb();
  await db
    .update(schema.servers)
    .set({ probe: JSON.stringify(probe), lastCheckedAt: new Date(), status: "connected", lastError: null })
    // Not when the server was disconnected or got a new key while its numbers were being read.
    .where(and(eq(schema.servers.id, server.id), eq(schema.servers.keyFingerprint, server.keyFingerprint)));
  return usageFromProbe(probe);
}

/**
 * Stop the service and delete the project's releases from the server. Previews
 * go too. `deleteData` also removes the shared data folder, so it is opt-in.
 */
export async function removeProjectFromServer(
  userId: string,
  projectId: string,
  options: {
    deleteData?: boolean;
    unitDir?: string;
    /** Only the project delete uses this: it connects while its own cleanup reservation exists. */
    connect?: { allowDuringCleanup?: boolean; cleanupExecutor?: boolean };
  } = {}
) {
  const project = await getProjectForUser(userId, projectId);
  const server = await getServerForUser(userId, project.serverId);
  const scope = serverDiscriminator(server.id);
  // Same source as the deploy pipeline, so a removal looks where the unit was installed.
  const unitDir = options.unitDir ?? (config().UNIT_DIR || DEFAULT_UNIT_DIR);
  const db = await getDb();

  const previews = await db
    .select()
    .from(schema.deployments)
    .where(
      and(
        eq(schema.deployments.projectId, project.id),
        eq(schema.deployments.env, "preview"),
        eq(schema.deployments.cleanedUp, false)
      )
    );

  await withServerSession(server, async (s) => {
    const probe = await probeSession(s);
    for (const p of previews) {
      const result = await s.script(
        removePreview({
          home: probe.home,
          slug: project.slug,
          releaseId: p.releaseId,
          unit: unitName(project.slug, { releaseId: p.releaseId }, scope),
          unitDir,
          docker: project.deploymentMode !== "native",
          scope,
        }),
        { timeoutMs: 60_000 }
      );
      if (result.code !== 0) {
        throw new HttpError(502, `Could not remove preview deployment ${p.releaseId.slice(0, 8)} from your container.`, "upstream");
      }
    }
    // Timers first, so none of them starts a job in a release that is about to be deleted.
    const jobUnits = await jobUnitNames(project.id, project.slug, scope);
    if (jobUnits.length > 0) {
      const result = await s.script(removeUnits(unitDir, jobUnits, project.slug, scope), { timeoutMs: 60_000 });
      if (result.code !== 0) {
        throw new HttpError(502, "Could not remove scheduled jobs from your container.", "upstream");
      }
    }
    const res = await s.script(
      removeProject({
        home: probe.home,
        slug: project.slug,
        unit: unitName(project.slug, undefined, scope),
        unitDir,
        deleteData: options.deleteData ?? false,
        docker: project.deploymentMode !== "native",
        scope,
      }),
      { timeoutMs: 60_000 }
    );
    if (res.code !== 0) {
      throw new HttpError(502, "Could not remove the project from your container.", "upstream");
    }
  }, options.connect);

  await db
    .update(schema.deployments)
    .set({ cleanedUp: true })
    .where(eq(schema.deployments.projectId, project.id));
}
