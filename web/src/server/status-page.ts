import { and, desc, eq, gte, inArray, isNull, lt } from "drizzle-orm";
import { audit } from "@/server/audit";
import { config } from "@/server/config";
import { randomToken } from "@/server/crypto";
import { MONITOR_EVENTS, shownMonitorState } from "@/server/deploy/app-state";
import { getDb, schema } from "@/server/db";
import { publicNameFor } from "@/server/preferences";
import { getProjectForUser } from "@/server/projects";
import { invalidateStatusPage } from "@/server/status-tags";

/**
 * A public page that says whether a project is answering. It shows the name,
 * the current state from the worker's checks, and recent outages, and nothing
 * else: no repository, port, server or commit. The address is an unguessable
 * key, and the owner can switch it off at any time.
 */

export function statusUrl(key: string) {
  return `${config().APP_URL.replace(/\/$/, "")}/status/${key}`;
}

export async function enableStatusPage(userId: string, projectId: string) {
  const project = await getProjectForUser(userId, projectId);
  if (project.statusKey) return { key: project.statusKey, url: statusUrl(project.statusKey) };
  const key = randomToken(9);
  const db = await getDb();
  // Claim the key conditionally: two concurrent enables must not hand out two
  // different URLs where only the last one is actually stored.
  const claimed = await db
    .update(schema.projects)
    .set({ statusKey: key, updatedAt: new Date() })
    .where(and(eq(schema.projects.id, project.id), isNull(schema.projects.statusKey)))
    .returning({ statusKey: schema.projects.statusKey });
  const storedKey = claimed[0]?.statusKey ?? (await getProjectForUser(userId, projectId)).statusKey;
  if (!storedKey) throw new Error("Could not enable the status page.");
  if (claimed.length > 0) await audit(userId, "status.enable", project.id);
  await invalidateStatusPage(storedKey);
  return { key: storedKey, url: statusUrl(storedKey) };
}

export async function disableStatusPage(userId: string, projectId: string) {
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  await db
    .update(schema.projects)
    .set({ statusKey: null, updatedAt: new Date() })
    .where(eq(schema.projects.id, project.id));
  await audit(userId, "status.disable", project.id);
  // Take the page down at once, not after the 60 seconds it may be kept.
  await invalidateStatusPage(project.statusKey);
}

export type Incident = { from: Date; to: Date | null };

/** Turn the down and up events, oldest first, into outages. Pure, so it is easy to test. */
export function incidentsFrom(events: { action: string; at: Date }[]): Incident[] {
  const out: Incident[] = [];
  let open: Incident | null = null;
  for (const e of events) {
    if (e.action === "monitor.down" && !open) {
      open = { from: e.at, to: null };
      out.push(open);
    } else if (e.action !== "monitor.down" && open) {
      open.to = e.at;
      open = null;
    }
  }
  return out;
}

/** Stretches where the server could not be reached, from the recorded events, oldest first. Pure. */
export function gapsFrom(events: { action: string; at: Date }[]): Incident[] {
  const out: Incident[] = [];
  let open: Incident | null = null;
  for (const e of events) {
    if (e.action === "monitor.unreachable") {
      if (!open) out.push((open = { from: e.at, to: null }));
    } else if (open) {
      open.to = e.at;
      open = null;
    }
  }
  return out;
}

/** How much of start to end the spans cover, in milliseconds. */
function covered(spans: Incident[], start: number, end: number, now: Date): number {
  let total = 0;
  for (const span of spans) {
    const from = Math.max(span.from.getTime(), start);
    const to = Math.min((span.to ?? now).getTime(), end);
    if (to > from) total += to - from;
  }
  return total;
}

/**
 * Share of the window the project was answering, from the recorded outages. Time in a gap, where nothing
 * is known, counts neither way.
 */
export function uptimePercent(incidents: Incident[], windowStart: Date, now: Date, gaps: Incident[] = []): number {
  const total = now.getTime() - windowStart.getTime() - covered(gaps, windowStart.getTime(), now.getTime(), now);
  if (total <= 0) return 100;
  const down = covered(incidents, windowStart.getTime(), now.getTime(), now);
  return Math.max(0, Math.min(100, (1 - down / total) * 100));
}

/** One day in the strip. `none` means no checks had run yet on that day. */
export type StripDay = {
  /** UTC date, YYYY-MM-DD. */
  day: string;
  state: "up" | "partial" | "down" | "none";
  /** Whole minutes the app was not answering that day. */
  downMinutes: number;
};

const DAY_MS = 86_400_000;

/**
 * One entry per UTC day, oldest first, ending with today. A day is `partial`
 * when the app was down for part of it, and `down` when it was down for more
 * than half. Days that ended before `firstCheckAt` had no checks yet, so they
 * are `none`. Pure, so it is easy to test.
 */
export function dailyStrip(
  incidents: Incident[],
  now: Date,
  days = 30,
  hasData = true,
  firstCheckAt: Date | null = null,
  gaps: Incident[] = []
): StripDay[] {
  const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const out: StripDay[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const start = todayStart - i * DAY_MS;
    const end = Math.min(start + DAY_MS, now.getTime());
    const day = new Date(start).toISOString().slice(0, 10);
    if (!hasData || (firstCheckAt !== null && end <= firstCheckAt.getTime())) {
      out.push({ day, state: "none", downMinutes: 0 });
      continue;
    }
    const down = covered(incidents, start, end, now);
    const unseen = covered(gaps, start, end, now);
    // The whole day in a gap says nothing, like a day before the first check.
    if (unseen > 0 && unseen >= end - start) {
      out.push({ day, state: "none", downMinutes: 0 });
      continue;
    }
    const state = down === 0 ? "up" : down * 2 > end - start - unseen ? "down" : "partial";
    out.push({ day, state, downMinutes: Math.round(down / 60_000) });
  }
  return out;
}

export type PublicStatus = {
  name: string;
  /** The owner's public name: their display name, or "Someone". Never their Hack Club name. */
  owner: string;
  workloadKind: "web" | "worker";
  state: "up" | "down" | "unknown";
  /** The owner stopped the app on purpose. */
  stopped: boolean;
  /** The app's server cannot be reached, so whether it is answering is not known. */
  unreachable: boolean;
  since: Date | null;
  uptime: number | null;
  windowDays: number;
  incidents: Incident[];
  days: StripDay[];
};

export async function publicStatus(key: string, now = new Date()): Promise<PublicStatus | null> {
  if (!/^[A-Za-z0-9_-]{8,40}$/.test(key)) return null;
  const db = await getDb();
  const project = await db
    .select()
    .from(schema.projects)
    .where(eq(schema.projects.statusKey, key))
    .get();
  if (!project) return null;

  const windowDays = 30;
  const windowStart = new Date(now.getTime() - windowDays * 86_400_000);
  // Start a little early so an outage that began before the window still pairs up.
  const earliest = new Date(windowStart.getTime() - 7 * 86_400_000);
  const recorded = and(eq(schema.auditLog.target, project.id), inArray(schema.auditLog.action, [...MONITOR_EVENTS]));
  const events = await db
    .select({ action: schema.auditLog.action, at: schema.auditLog.at })
    .from(schema.auditLog)
    .where(and(recorded, gte(schema.auditLog.at, earliest)))
    .orderBy(schema.auditLog.at, schema.auditLog.id);
  // An outage or gap may have begun before that, so take the last event before it too.
  const [before] = await db
    .select({ action: schema.auditLog.action, at: schema.auditLog.at })
    .from(schema.auditLog)
    .where(and(recorded, lt(schema.auditLog.at, earliest)))
    .orderBy(desc(schema.auditLog.at), desc(schema.auditLog.id))
    .limit(1);
  if (before && (before.action === "monitor.down" || before.action === "monitor.unreachable")) events.unshift(before);
  // What was still open ends when the owner stops the app.
  const bounded = (spans: Incident[]) => spans
    .map((i) => (i.to === null && project.stoppedAt ? { ...i, to: project.stoppedAt } : i))
    .filter((i) => (i.to ?? now) >= windowStart);
  const incidents = bounded(incidentsFrom(events));
  const gaps = bounded(gapsFrom(events));
  const unreachable = gaps.some((gap) => gap.to === null);
  const owner = await publicNameFor(project.userId);

  // Without checks there is nothing honest to say about uptime. A server out of reach leaves the past as it was.
  const hasData = (project.monitorState !== "unknown" || unreachable) &&
    covered(gaps, windowStart.getTime(), now.getTime(), now) < now.getTime() - windowStart.getTime();
  return {
    name: project.name,
    owner,
    workloadKind: project.workloadKind,
    state: shownMonitorState(project),
    stopped: project.stoppedAt !== null,
    unreachable,
    since: project.monitorSince,
    uptime: hasData ? uptimePercent(incidents, windowStart, now, gaps) : null,
    windowDays,
    incidents: incidents.slice(-10).reverse(),
    // Checks cannot have run before the project existed, so those days are `none`.
    days: dailyStrip(incidents, now, windowDays, hasData, project.createdAt, gaps),
  };
}
