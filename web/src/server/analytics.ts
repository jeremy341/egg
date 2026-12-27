import { createHmac } from "node:crypto";
import { and, desc, eq, gte, isNull, lt, lte, sql, type AnyColumn } from "drizzle-orm";
import { z } from "zod";
import { featuresForKey, getAnalyticsDefaults } from "@/server/analytics-config";
import { cleanPath, cleanReferrer, allowlistedUtm, windowStart } from "@/server/analytics-fields";
import { countryToStore } from "@/server/analytics-locations";
import { audit } from "@/server/audit";
import { config } from "@/server/config";
import { randomToken, sha256Hex } from "@/server/crypto";
import { getDb, schema } from "@/server/db";
import { HttpError } from "@/server/http";
import { getProjectForUser, getReadableProject } from "@/server/projects";

export { cleanPath, cleanReferrer };

/** Optional app analytics. No IP or cookie is stored; the visitor hash changes daily.
 * Every extra event is owner-enabled, and the collector enforces the same switches as the snippet.
 */

export const KEY_PREFIX = "nda_";
export const PAGEVIEW_KEEP_MS = 90 * 24 * 60 * 60 * 1000;
/** Live view heartbeats are deleted after an hour. */
export const LIVE_KEEP_MS = 60 * 60 * 1000;
/** The live view counts what happened in this window. */
export const LIVE_WINDOW_MS = 5 * 60 * 1000;

export function snippet(key: string): string {
  const base = config().APP_URL.replace(/\/$/, "");
  // The key is in the address too, so the server can send a script that only
  // contains the features this project has switched on.
  return `<script defer data-key="${key}" src="${base}/api/analytics/script?key=${key}"></script>`;
}

export async function enableAnalytics(userId: string, projectId: string) {
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  const candidate = KEY_PREFIX + randomToken(12);
  // Conditional write: only the first caller can set the key. Everyone else
  // gets the key that was actually persisted, so no one is handed a snippet
  // whose key lost the race and will never collect anything.
  const changed = await db
    .update(schema.projects)
    .set({ analyticsKey: candidate, updatedAt: new Date() })
    .where(and(eq(schema.projects.id, project.id), isNull(schema.projects.analyticsKey)))
    .returning({ analyticsKey: schema.projects.analyticsKey });
  if (changed.length === 0) {
    // Already enabled (by an earlier request or a concurrent one). Return the
    // stored key, and do not re-run the first-enable side effects or audit.
    const current = await db
      .select({ analyticsKey: schema.projects.analyticsKey })
      .from(schema.projects)
      .where(eq(schema.projects.id, project.id))
      .get();
    const key = current!.analyticsKey!;
    return { key, snippet: snippet(key) };
  }
  const key = changed[0].analyticsKey!;
  // A project that has never had settings starts from the person's account defaults
  // (all off unless they chose otherwise). One that already has settings keeps them.
  const defaults = await getAnalyticsDefaults(userId);
  if (Object.values(defaults).some(Boolean)) {
    await db
      .insert(schema.analyticsSettings)
      .values({
        projectId: project.id,
        clicks: defaults.clicks ?? false,
        time: defaults.time ?? false,
        funnel: defaults.funnel ?? false,
        referrers: defaults.referrers ?? false,
        vitals: defaults.vitals ?? false,
        events: defaults.events ?? false,
        live: defaults.live ?? false,
        retention: defaults.retention ?? false,
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
  }
  await audit(userId, "analytics.enable", project.id);
  return { key, snippet: snippet(key) };
}

/** Stop collecting. Existing numbers stay until they age out. */
export async function disableAnalytics(userId: string, projectId: string) {
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  await db
    .update(schema.projects)
    .set({ analyticsKey: null, updatedAt: new Date() })
    .where(eq(schema.projects.id, project.id));
  await audit(userId, "analytics.disable", project.id);
}

// ------------------------------------------------------------ collecting

const BOT = /bot|crawl|spider|slurp|preview|monitor|headless|lighthouse|curl|wget|python-requests/i;

export function isBot(ua: string): boolean {
  return BOT.test(ua);
}

/** Shared marker for untrusted addresses; skip per-address throttling so a proxy cannot consume the project limit. */
export const UNKNOWN_IP = "0.0.0.0";

export function visitorHash(args: { projectId: string; ip: string; ua: string; day: string }): string {
  return sha256Hex(`${config().APP_SECRET}|${args.day}|${args.projectId}|${args.ip}|${args.ua}`).slice(0, 16);
}

export const RETENTION_PERIOD_MS = 90 * 24 * 60 * 60 * 1000;

/** The id in the visitor's browser: random letters and digits, as the script makes it. */
export const BROWSER_ID = /^[A-Za-z0-9]{16,64}$/;

/** Store only a project-scoped HMAC of the browser ID; its key rotates every 90 days. */
export function retentionCode(args: { projectId: string; browserId: string; at: Date }): string {
  const period = Math.floor(args.at.getTime() / RETENTION_PERIOD_MS);
  const key = createHmac("sha256", config().APP_SECRET).update(`analytics retention v1|${period}`).digest();
  return createHmac("sha256", key).update(`${args.projectId}|${args.browserId}`).digest("hex").slice(0, 32);
}

const hit = z.object({
  p: z.string().max(2000).default("/"),
  /** Added by the current first-party snippet; legacy snippets' raw paths are discarded. */
  pt: z.literal(1).optional(),
  r: z.string().max(2000).optional(),
  us: z.string().max(400).optional(),
  um: z.string().max(400).optional(),
  uc: z.string().max(400).optional(),
  i: z.string().max(100).optional(),
});

// One page view per second per project and address is generous for a person and
// stops a loop from filling the database.
const recent = new Map<string, number>();
function tooFast(key: string, now: number): boolean {
  const last = recent.get(key) ?? 0;
  if (now - last < 1000) return true;
  recent.set(key, now);
  if (recent.size > 5000) for (const [k, t] of recent) if (now - t > 60_000) recent.delete(k);
  return false;
}

/** Bound project writes even when proxy addresses are untrusted or unavailable. */
export const PROJECT_WRITE_LIMIT = 200;
const PROJECT_WRITE_WINDOW_MS = 60_000;
const projectWrites = new Map<string, { start: number; n: number }>();
/** Whether this minute's budget is already spent. Counts nothing, so a refused sender can stop here. */
export function projectWriteBudgetSpent(projectId: string, nowMs: number): boolean {
  const w = projectWrites.get(projectId);
  return w !== undefined && nowMs - w.start < PROJECT_WRITE_WINDOW_MS && w.n >= PROJECT_WRITE_LIMIT;
}

export function overProjectWriteLimit(projectId: string, nowMs: number): boolean {
  const w = projectWrites.get(projectId);
  if (!w || nowMs - w.start >= PROJECT_WRITE_WINDOW_MS) {
    if (projectWrites.size > 5000) for (const [k, v] of projectWrites) if (nowMs - v.start >= PROJECT_WRITE_WINDOW_MS) projectWrites.delete(k);
    projectWrites.set(projectId, { start: nowMs, n: 1 });
    return false;
  }
  w.n += 1;
  return w.n > PROJECT_WRITE_LIMIT;
}

export async function recordPageview(
  key: string,
  raw: unknown,
  who: { ip: string; ua: string },
  now = new Date()
): Promise<boolean> {
  if (!key.startsWith(KEY_PREFIX) || isBot(who.ua)) return false;
  const parsed = hit.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, "Bad page view", "validation");
  const db = await getDb();
  const found = await featuresForKey(key);
  if (!found) return false;
  const project = { id: found.projectId };
  const f = found.features;
  // Looked at first, so a full project does not go on remembering new addresses.
  if (projectWriteBudgetSpent(project.id, now.getTime())) return false;
  // Per-address throttling only applies to a real address: the shared unknown
  // one must not throttle the whole project as a single visitor. It comes before
  // the count, so what one address is refused costs the project nothing.
  if (who.ip !== UNKNOWN_IP && tooFast(`${project.id}|${who.ip}`, now.getTime())) return false;
  // The per-project cap bounds writes whatever the address, and keeps applying
  // when every visitor shares the unknown one.
  if (overProjectWriteLimit(project.id, now.getTime())) return false;
  const d = parsed.data;
  // Each extra is stored only while its switch is on.
  const utm = f.campaigns ? allowlistedUtm({ source: d.us, medium: d.um, campaign: d.uc }, f.utmAllowlist) : null;
  await db.insert(schema.pageviews).values({
    projectId: project.id,
    at: now,
    path: d.pt === 1 ? cleanPath(d.p) : "/",
    referrer: f.referrers ? cleanReferrer(d.r) : null,
    utmSource: utm?.source ?? null,
    utmMedium: utm?.medium ?? null,
    utmCampaign: utm?.campaign ?? null,
    country: await countryToStore(f.locations, who.ip),
    vid: f.retention && d.i && BROWSER_ID.test(d.i) ? retentionCode({ projectId: project.id, browserId: d.i, at: now }) : null,
    visitor: visitorHash({
      projectId: project.id,
      ip: who.ip,
      ua: who.ua,
      day: now.toISOString().slice(0, 10),
    }),
  });
  return true;
}

export async function prunePageviews(now = new Date()) {
  const db = await getDb();
  // Per-project retention overrides are read in the delete query; projects that
  // predate this setting keep the existing 90-day policy. Event days are coarse
  // UTC buckets, so event rows may stay up to one extra day at the boundary.
  const retention = sql`coalesce((select ${schema.analyticsSettings.retentionDays}
    from ${schema.analyticsSettings} where ${schema.analyticsSettings.projectId} = ${schema.projects.id}), 90)`;
  const since = sql`${now.getTime()} - ${retention} * 86400000`;
  const sinceDayText = sql`date(${Math.floor(now.getTime() / 1000)}, 'unixepoch', '-' || ${retention} || ' days')`;
  // Driven from projects, so each one is a seek on the table's (project_id, time)
  // index. Asking the table for `time < cutoff` reads every stored row instead,
  // and this runs on every monitor pass while the event loop waits.
  for (const [table, time, cutoff] of [
    [schema.pageviews, schema.pageviews.at, since],
    [schema.analyticsEvents, schema.analyticsEvents.day, sinceDayText],
    [schema.analyticsVitals, schema.analyticsVitals.at, since],
    [schema.analyticsErrors, schema.analyticsErrors.at, since],
  ] as const) {
    await db.delete(table).where(sql`${table.id} in (select ${table.id} from ${schema.projects}
      cross join ${table} on ${table.projectId} = ${schema.projects.id} and ${time} < ${cutoff})`);
  }
  // Heartbeats are only for the last few minutes, so they go after an hour.
  await db.delete(schema.analyticsLive).where(lt(schema.analyticsLive.at, new Date(now.getTime() - LIVE_KEEP_MS)));
}

// ------------------------------------------------------------ reading

export type AnalyticsSummary = {
  days: number;
  views: number;
  /** Distinct visitors per day, added up. The same person on two days counts twice. */
  visitors: number;
  daily: { day: string; views: number; visitors: number }[];
  pages: { path: string; views: number }[];
  referrers: { host: string; views: number }[];
};

const dayExpr = sql<string>`strftime('%Y-%m-%d', ${schema.pageviews.at} / 1000, 'unixepoch')`;

export async function analyticsSummary(
  userId: string,
  projectId: string,
  days = 30,
  now = new Date()
): Promise<AnalyticsSummary> {
  const project = await getReadableProject(userId, projectId);
  const db = await getDb();
  // Midnight of the daily series' first day (sinceDay-style), so the pages and
  // referrers lists cover the same days as the chart and not a rolling window.
  const since = windowStart(days, now);
  const where = and(eq(schema.pageviews.projectId, project.id), gte(schema.pageviews.at, since), lte(schema.pageviews.at, now));

  const rows = await db
    .select({
      day: dayExpr,
      views: sql<number>`count(*)`,
      visitors: sql<number>`count(distinct ${schema.pageviews.visitor})`,
    })
    .from(schema.pageviews)
    .where(where)
    .groupBy(dayExpr);
  const byDay = new Map(rows.map((r) => [r.day, r]));

  // Every day in the range, so a quiet day is a zero and not a missing bar.
  const daily: AnalyticsSummary["daily"] = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(now.getTime() - i * 86_400_000).toISOString().slice(0, 10);
    const r = byDay.get(day);
    daily.push({ day, views: Number(r?.views ?? 0), visitors: Number(r?.visitors ?? 0) });
  }

  const pages = await db
    .select({ path: schema.pageviews.path, views: sql<number>`count(*)` })
    .from(schema.pageviews)
    .where(where)
    .groupBy(schema.pageviews.path)
    .orderBy(desc(sql`count(*)`))
    .limit(10);
  const referrers = await db
    .select({ host: schema.pageviews.referrer, views: sql<number>`count(*)` })
    .from(schema.pageviews)
    .where(and(where, sql`${schema.pageviews.referrer} is not null`))
    .groupBy(schema.pageviews.referrer)
    .orderBy(desc(sql`count(*)`))
    .limit(10);

  return {
    days,
    views: daily.reduce((n, d) => n + d.views, 0),
    visitors: daily.reduce((n, d) => n + d.visitors, 0),
    daily,
    pages: pages.map((p) => ({ path: p.path, views: Number(p.views) })),
    referrers: referrers.map((r) => ({ host: r.host ?? "", views: Number(r.views) })),
  };
}

export type CampaignsSummary = {
  days: number;
  rows: { campaign: string; source: string | null; medium: string | null; views: number }[];
};

/** The top campaigns (the utm_campaign of a page view) with their source and medium, for the last `days` days. */
export async function campaignsSummary(
  userId: string,
  projectId: string,
  days = 30,
  now = new Date()
): Promise<CampaignsSummary> {
  const project = await getReadableProject(userId, projectId);
  const db = await getDb();
  // The same calendar days as the daily chart and the page lists, not a rolling window.
  const since = windowStart(days, now);
  const rows = await db
    .select({
      campaign: schema.pageviews.utmCampaign,
      source: schema.pageviews.utmSource,
      medium: schema.pageviews.utmMedium,
      views: sql<number>`count(*)`,
    })
    .from(schema.pageviews)
    .where(
      and(
        eq(schema.pageviews.projectId, project.id),
        gte(schema.pageviews.at, since),
        lte(schema.pageviews.at, now),
        sql`${schema.pageviews.utmCampaign} is not null`
      )
    )
    .groupBy(schema.pageviews.utmCampaign, schema.pageviews.utmSource, schema.pageviews.utmMedium)
    .orderBy(desc(sql`count(*)`), schema.pageviews.utmCampaign)
    .limit(10);
  return {
    days,
    rows: rows.map((r) => ({ campaign: r.campaign ?? "", source: r.source, medium: r.medium, views: Number(r.views) })),
  };
}
