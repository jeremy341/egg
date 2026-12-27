import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDb, schema } from "@/server/db";
import { updateFeatures } from "@/server/analytics-config";
import { flowSummary, type FlowSummary } from "@/server/analytics-flow";
import { upsertUser } from "@/server/auth/session";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
let otherId: string;
let serverId: string;
let otherServerId: string;
let n = 0;
const now = new Date("2026-11-04T12:00:00Z");

type View = { visitor: string; at: Date; path: string; referrer: string | null };

/** A page view on a UTC day and time. */
const view = (visitor: string, day: string, time: string, path: string, referrer: string | null = null): View => ({
  visitor,
  at: new Date(`${day}T${time}Z`),
  path,
  referrer,
});

/** Stores the page views in a project of their own and reads its flow. */
async function flowOf(rows: View[]): Promise<FlowSummary> {
  const projectId = await newProject(userId, serverId);
  await updateFeatures(userId, projectId, { referrers: true });
  const db = await getDb();
  for (let i = 0; i < rows.length; i += 1000) {
    await db.insert(schema.pageviews).values(rows.slice(i, i + 1000).map((r) => ({ projectId, ...r })));
  }
  return flowSummary(userId, projectId, 30, new Date("2026-11-05T12:00:00Z"));
}

const linkValue = (s: FlowSummary, source: string, target: string) =>
  s.links.find((l) => l.source === source && l.target === target)?.value ?? 0;

async function newProject(owner: string, server: string) {
  n += 1;
  const p = await createProject(owner, {
    serverId: server,
    repoUrl: "https://github.com/sam/app.git",
    runtime: "node" as const,
    port: 8000 + n,
    name: `Flow ${n}`,
    slug: `flow-${n}`,
  });
  return p.id;
}

beforeAll(async () => {
  ctx = await useFreshDb();
  userId = (await upsertUser({ id: "fl1", name: "Flow", email: null, slackId: null })).id;
  otherId = (await upsertUser({ id: "fl2", name: "Other", email: null, slackId: null })).id;
  serverId = (await createServer(userId, "flow-r")).id;
  otherServerId = (await createServer(otherId, "flow-o")).id;
});
afterAll(async () => {
  await ctx.cleanup();
});

describe("the counted flow", () => {
  it("names a direct first page and a single page visit as Left", async () => {
    const s = await flowOf(
      [
        view("a", "2026-11-04", "10:00:00", "/"),
        view("a", "2026-11-04", "10:05:00", "/pricing"),
        view("b", "2026-11-04", "11:00:00", "/"),
      ]
    );
    expect(s.enabled).toBe(true);
    expect(s.days).toBe(30);
    expect(s.visits).toBe(2);
    expect(linkValue(s, "from:Direct", "first:/")).toBe(2);
    expect(linkValue(s, "first:/", "next:/pricing")).toBe(1);
    expect(linkValue(s, "first:/", "next:Left")).toBe(1);
  });

  it("uses the first view's referrer and orders visits by time, not by input order", async () => {
    const s = await flowOf(
      [
        view("a", "2026-11-04", "10:05:00", "/pricing", "news.example"),
        view("a", "2026-11-04", "10:00:00", "/", "news.example"),
      ]
    );
    expect(linkValue(s, "from:news.example", "first:/")).toBe(1);
    expect(linkValue(s, "first:/", "next:/pricing")).toBe(1);
  });

  it("groups the rest of each column as Other", async () => {
    // Ten visits from referrers a (3), b (2), c, d, e, f, g (1 each): f and g fall outside the top five.
    const referrers: [string, number][] = [["a.com", 3], ["b.com", 2], ["c.com", 1], ["d.com", 1], ["e.com", 1], ["f.com", 1], ["g.com", 1]];
    const rows: View[] = [];
    let k = 0;
    for (const [host, count] of referrers) {
      for (let i = 0; i < count; i++) {
        k += 1;
        rows.push(view(`r${k}`, "2026-11-04", "09:00:00", "/", host));
      }
    }
    const s = await flowOf(rows);
    expect(s.visits).toBe(10);
    expect(linkValue(s, "from:a.com", "first:/")).toBe(3);
    expect(linkValue(s, "from:e.com", "first:/")).toBe(1);
    expect(linkValue(s, "from:Other", "first:/")).toBe(2);
    expect(s.links.some((l) => l.source === "from:f.com")).toBe(false);

    // Nine visits to /a (2) and /b to /h (1 each): /g and /h fall outside the top six first pages.
    const pages = ["/a", "/a", "/b", "/c", "/d", "/e", "/f", "/g", "/h"];
    const byPage = await flowOf(pages.map((p, i) => view(`p${i}`, "2026-11-04", "09:00:00", p)));
    expect(linkValue(byPage, "from:Direct", "first:Other")).toBe(2);
    expect(linkValue(byPage, "first:Other", "next:Left")).toBe(2);
    expect(linkValue(byPage, "from:Direct", "first:/a")).toBe(2);

    // Eight visits whose second pages are /n1 (2) and /n2 to /n8 (1 each): /n7 and /n8 fall outside the top six.
    const nexts = ["/n1", "/n1", "/n2", "/n3", "/n4", "/n5", "/n6", "/n7", "/n8"];
    const rowsNext = nexts.flatMap((p, i) => [
      view(`q${i}`, "2026-11-04", "08:00:00", "/"),
      view(`q${i}`, "2026-11-04", "08:01:00", p),
    ]);
    const byNext = await flowOf(rowsNext);
    expect(linkValue(byNext, "first:/", "next:Other")).toBe(2);
    expect(linkValue(byNext, "first:/", "next:/n1")).toBe(2);
  });

  it("counts each visit separately, even two visitors at the same time or one visitor hash on two days", async () => {
    const sameTime = await flowOf(
      [view("v1", "2026-11-04", "10:00:00", "/"), view("v2", "2026-11-04", "10:00:00", "/")]
    );
    expect(sameTime.visits).toBe(2);
    expect(linkValue(sameTime, "from:Direct", "first:/")).toBe(2);

    const sameHashTwoDays = await flowOf(
      [view("v1", "2026-11-04", "10:00:00", "/"), view("v1", "2026-11-05", "10:00:00", "/")]
    );
    expect(sameHashTwoDays.visits).toBe(2);
  });

  it("counts every visit of a busy project", async () => {
    // More page views than one read used to load: the oldest visits were dropped or cut in half.
    const visits = 20_000;
    const start = Date.parse("2026-11-04T00:00:00Z");
    const rows = Array.from({ length: visits }, (_, i) =>
      ["/", "/pricing", "/docs"].map((path, k): View => ({
        visitor: `v${i}`,
        at: new Date(start + i * 1000 + k * 60_000),
        path,
        referrer: k === 0 ? "news.example" : null,
      }))
    ).flat();
    const s = await flowOf(rows);
    expect(s.visits).toBe(visits);
    expect(s.links).toEqual([
      { source: "first:/", target: "next:/pricing", value: visits },
      { source: "from:news.example", target: "first:/", value: visits },
    ]);
  });
});

describe("flowSummary", () => {
  it("is empty and disabled while the referrers switch is off", async () => {
    const p = await newProject(userId, serverId);
    const db = await getDb();
    await db.insert(schema.pageviews).values({
      projectId: p,
      at: new Date("2026-11-04T10:00:00Z"),
      path: "/",
      referrer: "news.example",
      visitor: "v1",
    });
    expect(await flowSummary(userId, p, 30, now)).toEqual({ days: 30, enabled: false, visits: 0, links: [] });
  });

  it("builds the flow from stored page views of this project only, in the range", async () => {
    const p = await newProject(userId, serverId);
    const other = await newProject(userId, serverId);
    await updateFeatures(userId, p, { referrers: true });
    const db = await getDb();
    const rows = [
      { projectId: p, at: "2026-11-04T10:00:00Z", path: "/", referrer: "news.example", visitor: "v1" },
      { projectId: p, at: "2026-11-04T10:01:00Z", path: "/pricing", referrer: null, visitor: "v1" },
      { projectId: p, at: "2026-11-04T11:00:00Z", path: "/", referrer: null, visitor: "v2" },
      { projectId: p, at: "2026-09-01T11:00:00Z", path: "/old", referrer: null, visitor: "v3" },
      { projectId: other, at: "2026-11-04T11:30:00Z", path: "/", referrer: "other.example", visitor: "v9" },
    ];
    for (const r of rows) await db.insert(schema.pageviews).values({ ...r, at: new Date(r.at) });
    const s = await flowSummary(userId, p, 30, now);
    expect(s.enabled).toBe(true);
    expect(s.visits).toBe(2);
    expect(linkValue(s, "from:news.example", "first:/")).toBe(1);
    expect(linkValue(s, "from:Direct", "first:/")).toBe(1);
    expect(linkValue(s, "first:/", "next:/pricing")).toBe(1);
    expect(linkValue(s, "first:/", "next:Left")).toBe(1);
    expect(s.links.some((l) => l.target === "first:/old" || l.source === "from:other.example")).toBe(false);
  });

  it("refuses another user's project with a 404", async () => {
    const theirs = await newProject(otherId, otherServerId);
    await expect(flowSummary(userId, theirs, 30, now)).rejects.toMatchObject({ status: 404 });
  });
});
