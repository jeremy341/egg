import { sql } from "drizzle-orm";
import { windowStart } from "@/server/analytics-fields";
import { getFeatures } from "@/server/analytics-config";
import { getDb } from "@/server/db";
import { getReadableProject } from "@/server/projects";

/**
 * How visits move through the site, for a three-column flow chart:
 * where the visit came from, the first page, and the second page.
 *
 * A visit is every page view of one visitor value on one UTC day, in time order.
 * The visitor value is a daily hash, so it already changes each day. Read-only:
 * no visitor value is returned, only counts.
 */

export type FlowLink = { source: string; target: string; value: number };

export type FlowSummary = {
  days: number;
  /** False when the project does not record referrers; then `links` is empty. */
  enabled: boolean;
  /** Visits counted: one per visitor per UTC day. */
  visits: number;
  links: FlowLink[];
};

/** Visits that came from the same place and started with the same two pages. */
export type FlowVisits = { referrer: string | null; first: string; next: string | null; count: number };

const TOP_REFERRERS = 5;
const TOP_PAGES = 6;

const DIRECT = "from:Direct";
const LEFT = "next:Left";

/** Keeps the `limit` most common values (ties by name) and maps the rest to `other`. */
function topKeep(counts: Map<string, number>, limit: number, other: string): (value: string) => string {
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, limit)
    .map(([value]) => value);
  const keep = new Set(top);
  return (value) => (keep.has(value) ? value : other);
}

/**
 * Counts the flow links from grouped visits. Pure: the caller loads the groups.
 * `Direct` and `Left` are always kept and do not count toward the limits of
 * 5 referrers and 6 pages per column.
 */
export function summariseFlow(groups: FlowVisits[], days: number): FlowSummary {
  const visits = groups.map((g) => ({
    from: g.referrer ? `from:${g.referrer}` : DIRECT,
    first: `first:${g.first}`,
    next: g.next === null ? LEFT : `next:${g.next}`,
    count: g.count,
  }));

  const countOf = (pick: (v: (typeof visits)[number]) => string, skip: string | null) => {
    const counts = new Map<string, number>();
    for (const v of visits) {
      const value = pick(v);
      if (value === skip) continue;
      counts.set(value, (counts.get(value) ?? 0) + v.count);
    }
    return counts;
  };

  const fromNode = topKeep(countOf((v) => v.from, DIRECT), TOP_REFERRERS, "from:Other");
  const firstNode = topKeep(countOf((v) => v.first, null), TOP_PAGES, "first:Other");
  const nextNode = topKeep(countOf((v) => v.next, LEFT), TOP_PAGES, "next:Other");

  const linkCounts = new Map<string, FlowLink>();
  const add = (source: string, target: string, count: number) => {
    const key = `${source}\u0000${target}`;
    const link = linkCounts.get(key);
    if (link) link.value += count;
    else linkCounts.set(key, { source, target, value: count });
  };
  for (const v of visits) {
    const from = v.from === DIRECT ? DIRECT : fromNode(v.from);
    const first = firstNode(v.first);
    const next = v.next === LEFT ? LEFT : nextNode(v.next);
    add(from, first, v.count);
    add(first, next, v.count);
  }

  const links = [...linkCounts.values()].sort(
    (a, b) => b.value - a.value || a.source.localeCompare(b.source) || a.target.localeCompare(b.target)
  );
  return { days, enabled: true, visits: visits.reduce((sum, v) => sum + v.count, 0), links };
}

/** The visit flow of the project for the last `days` days. Empty when the referrers switch is off. */
export async function flowSummary(userId: string, projectId: string, days = 30, now = new Date()): Promise<FlowSummary> {
  const project = await getReadableProject(userId, projectId);
  const features = await getFeatures(project.id);
  if (!features.referrers) return { days, enabled: false, visits: 0, links: [] };

  const db = await getDb();
  const since = windowStart(days, now);
  // Grouped by the database, so a busy project's whole range counts without loading its page views.
  const groups = await db.all<{ referrer: string | null; first: string; next: string | null; n: number }>(sql`
    with views as (
      select visitor, path, referrer, date(at / 1000, 'unixepoch') as day,
        row_number() over (partition by visitor, date(at / 1000, 'unixepoch') order by at, id) as nth
      from pageviews
      where project_id = ${project.id} and at >= ${since.getTime()} and at <= ${now.getTime()}
    ), visits as (
      select max(case when nth = 1 then referrer end) as referrer,
        max(case when nth = 1 then path end) as first,
        max(case when nth = 2 then path end) as next
      from views
      where nth <= 2
      group by visitor, day
    )
    select referrer, first, next, count(*) as n from visits group by referrer, first, next`);
  return summariseFlow(
    groups.map((g) => ({ referrer: g.referrer, first: g.first, next: g.next, count: Number(g.n) })),
    days
  );
}
