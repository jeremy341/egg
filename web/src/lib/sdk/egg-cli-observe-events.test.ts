import { describe, expect, it } from "vitest";
import type { FetchInit, FetchLike, FetchResponse } from "./egg";
import { run } from "../../../scripts/egg-cli.mjs";
import { refusal } from "@/server/test/v1-refusal";

const TOKEN = "egg_observe_test_token123";
const URL_BASE = "https://egg.example.com";
const ENV = { EGG_TOKEN: TOKEN, EGG_URL: URL_BASE };

function reply(status: number, body: unknown): FetchResponse {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => text };
}

type Handler = (call: { url: URL; init: FetchInit }) => FetchResponse | Error | Promise<FetchResponse>;
type Routes = Record<string, FetchResponse | Handler>;

function routes(table: Routes) {
  const calls: { method: string; path: string; search: string; body: unknown; auth: string | undefined }[] = [];
  const fetch: FetchLike = async (rawUrl, init) => {
    const url = new URL(rawUrl);
    calls.push({
      method: init.method,
      path: url.pathname,
      search: url.search,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      auth: init.headers.Authorization,
    });
    const entry = table[`${init.method} ${url.pathname}`];
    if (!entry) return reply(404, { error: { code: "not_found", message: `No fake route for ${init.method} ${url.pathname}` } });
    const answer = typeof entry === "function" ? await entry({ url, init }) : entry;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { fetch, calls };
}

async function egg(argv: string[], table: Routes = {}) {
  const { fetch, calls } = routes(table);
  let out = "";
  let err = "";
  const code = await run(argv, {
    env: ENV,
    fetch,
    stdout: { isTTY: true, write: (s: string) => void (out += s) },
    stderr: { write: (s: string) => void (err += s) },
    sleep: async () => false,
    pollMs: 1,
  });
  return { code, out, err, calls };
}

const deployment = { id: "dep_1", projectId: "p_1", projectSlug: "app", env: "production", state: "ready" };

describe("observe-events CLI commands", () => {
  it("filters deployment log entries", async () => {
    const r = await egg(["observe", "logs", "dep_1", "--tail", "25", "--search", "keep", "--level", "error", "--json"], {
      "GET /api/v1/deployments/dep_1/logs": reply(200, {
        deploymentId: "dep_1",
        lines: [
          { id: 1, at: "2026-11-25T10:00:00Z", level: "info", message: "keep this" },
          { id: 2, at: "2026-11-25T10:01:00Z", level: "error", message: "keep this" },
          { id: 3, at: "2026-11-25T10:02:00Z", level: "error", message: "skip this" },
        ],
        nextAfter: 3,
        more: false,
      }),
    });
    expect(r.code).toBe(0);
    expect(r.calls.map((call) => call.path)).toEqual(["/api/v1/deployments/dep_1/logs"]);
    expect(new URLSearchParams(r.calls[0].search).get("limit")).toBe("1000");
    expect(JSON.parse(r.out)).toEqual({
      deploymentId: "dep_1",
      lines: [{ id: 2, at: "2026-11-25T10:01:00Z", level: "error", message: "keep this" }],
      nextAfter: 3,
      more: false,
    });
  });

  it("--tail keeps the newest lines across every page, waiting out a rate limit", async () => {
    const line = (id: number) => ({ id, at: "2026-11-25T10:00:00Z", level: "info", message: `line ${id}` });
    let out = "";
    const answers = [
      reply(200, { deploymentId: "dep_1", lines: [line(1), line(2)], nextAfter: 2, more: true }),
      reply(429, { error: { code: "rate_limited", message: "slow down" } }),
      reply(200, { deploymentId: "dep_1", lines: [line(3), line(4)], nextAfter: 4, more: false }),
    ];
    const r = await run(["observe", "logs", "dep_1", "--tail", "3", "--json"], {
      env: ENV,
      fetch: routes({ "GET /api/v1/deployments/dep_1/logs": () => answers.shift()! }).fetch,
      stdout: { isTTY: true, write: (s: string) => void (out += s) },
      stderr: { write: () => {} },
      sleep: async () => undefined,
    });
    expect(r).toBe(0);
    expect(JSON.parse(out).lines.map((entry: { id: number }) => entry.id)).toEqual([2, 3, 4]);
  });

  it("resolves a deployment to the project anomaly summary", async () => {
    const anomalies = { anomalies: [{ kind: "memory", count: 2 }] };
    const r = await egg(["observe", "errors", "dep_1", "--window", "5m", "--json"], {
      "GET /api/v1/deployments/dep_1": reply(200, { deployment }),
      "GET /api/v1/projects/p_1/anomalies": reply(200, anomalies),
    });
    expect(r.code).toBe(0);
    expect(r.calls.map((call) => call.path)).toEqual(["/api/v1/deployments/dep_1", "/api/v1/projects/p_1/anomalies"]);
    expect(JSON.parse(r.out)).toEqual(anomalies);
  });

  it("filters the activity feed by category and deployment and sends the cursor", async () => {
    const r = await egg(["observe", "activity", "dep_1", "--kinds", "deploy,error", "--limit", "25", "--cursor", "page-a", "--json"], {
      "GET /api/v1/activity": reply(200, {
        items: [
          { id: 1, kind: "deploy", action: "released", label: "Released dep_1", target: { name: "dep_1", gone: false }, fields: [], at: "2026-11-25T10:00:00Z" },
          { id: 2, kind: "access", action: "login", label: "Signed in", target: null, fields: [], at: "2026-11-25T09:00:00Z" },
        ],
        nextCursor: null,
        total: 2,
      }),
    });
    expect(r.code).toBe(0);
    expect(r.calls).toHaveLength(1);
    const query = new URLSearchParams(r.calls[0].search);
    expect(query.get("limit")).toBe("25");
    expect(query.get("cursor")).toBe("page-a");
    expect(JSON.parse(r.out).items).toHaveLength(1);
    expect(JSON.parse(r.out).items[0].id).toBe(1);
  });

  // A change feed's nextCursor points to older entries, so a tail that keeps it walks into the past.
  it("tails the newest entries, replaying only what is newer than --since-id", async () => {
    const at = (second: number) => ({ time: new Date(second * 1000).toISOString(), kind: "deployments", actor: "sam", summary: `event ${second}` });
    const answers = [
      { items: [at(3), at(2), at(1)], nextCursor: "1000.1" },
      // More new entries than one page holds: the tail reads on until it meets one it has shown.
      { items: [at(6), at(5)], nextCursor: "5000.5" },
      { items: [at(4), at(3)], nextCursor: "3000.3" },
    ];
    const r = await egg(["events", "tail", "--types", "deployments", "--since-id", "1000.1"], {
      "GET /api/v1/projects": reply(200, { projects: [{ id: "p_1", slug: "app" }] }),
      "GET /api/v1/projects/p_1/changes": () => {
        const next = answers.shift();
        return next ? reply(200, next) : reply(503, { error: { code: "unavailable", message: "temporary" } });
      },
    });
    expect(r.code).toBe(7);
    expect(r.out.match(/event \d/g)).toEqual(["event 2", "event 3", "event 4", "event 5", "event 6"]);
    expect(r.calls.slice(1).map((call) => new URLSearchParams(call.search).get("cursor"))).toEqual([null, null, "5000.5", null]);

    const unknown = await egg(["events", "tail", "--since-id", "evt_1"]);
    expect(unknown.code).toBe(2);
  });

  // The audit endpoint takes neither filter, so the CLI applies them to the pages it reads.
  it("filters audit entries itself, across every page with --all", async () => {
    const entry = (id: number, action: string, targetId: string) => ({ id, action, targetId, meta: {}, at: "2026-01-02T03:04:05.000Z" });
    const page = (entries: ReturnType<typeof entry>[], nextCursor: string | null) => reply(200, { entries, items: entries, nextCursor, total: 4 });
    const table = {
      "GET /api/v1/audit-log": ({ url }: { url: URL }) =>
        url.searchParams.get("cursor") === "1000.2"
          ? page([entry(3, "deploy.trigger", "dep_1"), entry(4, "deploy.trigger", "dep_2")], null)
          : page([entry(1, "deploy.trigger", "dep_1"), entry(2, "env.set", "dep_1")], "1000.2"),
    };
    const filters = ["--deployment", "dep_1", "--action", "deploy.trigger"];
    const r = await egg(["audit", "list", ...filters, "--limit", "2", "--all", "--json"], table);
    expect(r.code).toBe(0);
    expect(r.calls.map((call) => refusal(call))).toEqual([null, null]);
    const printed = JSON.parse(r.out) as Record<"items" | "entries", { id: number }[]>;
    expect(printed.items.map((item) => item.id)).toEqual([1, 3]);
    expect(printed.entries.map((item) => item.id)).toEqual([1, 3]);

    const onePage = await egg(["audit", "list", ...filters], table);
    expect(onePage.out).toContain("--all");
  });

  it("rejects a log tail outside the documented limit as a usage error", async () => {
    const r = await egg(["observe", "logs", "dep_1", "--tail", "20001"]);
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
  });
});
