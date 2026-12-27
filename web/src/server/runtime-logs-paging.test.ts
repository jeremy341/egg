import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ dir: "" }));

vi.mock("@/server/projects", () => ({
  getReadableProject: async () => ({ id: "p-1", userId: "u-1", serverId: "s-1", slug: "app" }),
  getProjectForUser: vi.fn(),
}));
vi.mock("@/server/crash-events", () => ({ captureCrashFromJournalLines: async () => undefined }));
// The scripts run in a real shell, against a journalctl that reads a journal from a file.
vi.mock("@/server/servers", () => ({
  getServerForUser: async () => ({ id: "s-1" }),
  withServerSession: async (_server: unknown, fn: (s: unknown) => unknown) =>
    fn({
      script: async (body: string) => {
        const r = spawnSync("bash", ["-s"], {
          input: body,
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
          env: { ...process.env, PATH: `${mocks.dir}:${process.env.PATH}` },
        });
        return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
      },
    }),
}));

import { exportRuntimeLogs, fetchRuntimeLogContext, fetchRuntimeLogPage } from "@/server/runtime-info";

const JOURNALCTL = `#!${process.execPath}
const { readFileSync } = require("node:fs");
const args = process.argv.slice(2);
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const micros = (raw, fallback) => {
  if (raw === undefined) return fallback;
  const m = /^@(\\d+)(?:\\.(\\d{1,6}))?$/.exec(raw);
  if (!m) { console.log("Failed to parse timestamp: " + raw); process.exit(1); }
  return Number(m[1]) * 1e6 + Number((m[2] ?? "").padEnd(6, "0"));
};
const from = micros(value("--since"), 0);
const to = micros(value("--until"), Infinity);
let entries = JSON.parse(readFileSync(__dirname + "/journal.json", "utf8")).filter(([at]) => at >= from && at <= to);
const n = value("-n");
if (n !== undefined) entries = entries.slice(-Number(n));
if (entries.length === 0) console.log("-- No entries --");
for (const [at, text] of entries) console.log(new Date(at / 1000).toISOString().slice(0, 19) + "+0000 host app[1]: " + text);
`;

const T0 = Date.UTC(2026, 10, 5, 10, 0, 0);
/** Entries as [microseconds, message]. */
const journal = (entries: [number, string][]) => writeFileSync(path.join(mocks.dir, "journal.json"), JSON.stringify(entries));
const messages = (lines: string[]) => lines.map((l) => l.split("]: ")[1]);

beforeAll(() => {
  mocks.dir = mkdtempSync(path.join(tmpdir(), "egg-journal-"));
  writeFileSync(path.join(mocks.dir, "journalctl"), JOURNALCTL);
  chmodSync(path.join(mocks.dir, "journalctl"), 0o755);
});
afterAll(() => rmSync(mocks.dir, { recursive: true, force: true }));

describe("paging through a second with more lines than one read holds", () => {
  // 2,500 lines in one second, with quiet lines on both sides.
  const burst: [number, string][] = [
    [(T0 - 5000) * 1000, "first"],
    ...Array.from({ length: 2500 }, (_, i): [number, string] => [T0 * 1000 + i * 100, `burst-${i}`]),
    [(T0 + 5000) * 1000, "last"],
  ];

  it("exports every line, and says so", async () => {
    journal(burst);
    const all = await exportRuntimeLogs("u-1", "p-1");
    expect(messages(all.lines)).toEqual(burst.map(([, text]) => text));
    expect(all.truncated).toBe(false);
  });

  it("reaches the lines before it page by page, without repeats", async () => {
    journal(burst);
    const pages: string[][] = [];
    let before: string | null = null;
    for (let i = 0; i < 20; i++) {
      const page: { lines: string[]; older: string | null } = await fetchRuntimeLogPage("u-1", "p-1", 300, "", { before });
      pages.unshift(page.lines);
      before = page.older;
      if (!before) break;
    }
    expect(messages(pages.flat())).toEqual(burst.map(([, text]) => text));
  });

  it("still says truncated when the cap leaves lines out", async () => {
    journal(burst);
    const some = await exportRuntimeLogs("u-1", "p-1", { max: 1500 });
    expect(some.lines).toHaveLength(1500);
    expect(messages(some.lines).at(-1)).toBe("last");
    expect(some.truncated).toBe(true);
  });

  it("does not return journalctl's notice for an empty journal as a line", async () => {
    journal([]);
    expect(await fetchRuntimeLogPage("u-1", "p-1", 300)).toEqual({ lines: [], older: null });
  });
});

describe("log context", () => {
  const entries = Array.from({ length: 100 }, (_, i): [number, string] => [(T0 + i * 1000) * 1000, `m${i}`]);

  it("keeps the lines nearest the moment when the window holds more than the limit", async () => {
    journal(entries);
    const out = await fetchRuntimeLogContext("u-1", "p-1", T0 + 40_000, 60, 60, 10);
    expect(messages(out.lines)).toEqual(["m36", "m37", "m38", "m39", "m40", "m41", "m42", "m43", "m44", "m45"]);
    expect(out.truncated).toBe(true);
  });

  it("gives one side the room the other does not use", async () => {
    journal(entries);
    const out = await fetchRuntimeLogContext("u-1", "p-1", T0 + 1_500, 60, 60, 10);
    expect(messages(out.lines)).toEqual(["m0", "m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9"]);
    expect(out.truncated).toBe(true);
  });

  it("returns the whole window, once, when it fits", async () => {
    journal(entries);
    const out = await fetchRuntimeLogContext("u-1", "p-1", T0 + 40_000, 2, 3, 200);
    expect(messages(out.lines)).toEqual(["m38", "m39", "m40", "m41", "m42", "m43"]);
    expect(out.truncated).toBe(false);
    expect(await fetchRuntimeLogContext("u-1", "p-1", T0 - 100_000, 2, 3, 200)).toEqual({ lines: [], truncated: false });
  });
});
