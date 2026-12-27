import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { newId } from "@/server/crypto";
import { schema } from "@/server/db";
import {
  boundCrashOutput,
  captureCrashEventSafe,
  crashGroupKey,
  crashKindFromResult,
  detectCrashFromJournal,
  journalTimestamp,
  normalizeErrorLine,
  pickErrorLine,
  recordCrashEvent,
  type CrashOccurrence,
} from "@/server/crash-events";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let projectId: string;

/** A journal line the way journalctl -o short-iso writes it: stamp, one space, message. */
const at = (seconds: number) => `2026-12-01T10:00:${String(seconds).padStart(2, "0")}.123456+0000 `;

const occurrence = (overrides: Partial<CrashOccurrence> = {}): CrashOccurrence => ({
  projectId,
  kind: "exit_code",
  result: null,
  exitCode: 1,
  exitSignal: null,
  outputLines: [
    `${at(0)}app booted`,
    `${at(5)}Error: Cannot find module 'left-pad'`,
    `${at(6)}egg-app.service: Main process exited, code=exited, status=1/FAILURE`,
    `${at(6)}egg-app.service: Failed with result 'exit-code'.`,
  ],
  restarts: 4,
  releaseId: null,
  at: journalTimestamp(`${at(6)}egg-app.service: Failed with result 'exit-code'.`),
  ...overrides,
});

beforeAll(async () => {
  ctx = await useFreshDb();
  const db = ctx.db;
  const user = await db
    .insert(schema.users)
    .values({ id: "u1", hackClubId: "h1", name: "Sam", emailVerified: false, createdAt: new Date() })
    .returning()
    .then((r) => r[0]);
  const server = await db
    .insert(schema.servers)
    .values({
      id: "s1",
      userId: user.id,
      nestUsername: "sam",
      host: "nest.test",
      publicKey: "key",
      privateKeyEnc: "sealed",
      keyFingerprint: "fp",
      createdAt: new Date(),
    })
    .returning()
    .then((r) => r[0]);
  projectId = (
    await db
      .insert(schema.projects)
      .values({
        id: newId(),
        userId: user.id,
        serverId: server.id,
        slug: "app",
        name: "App",
        repoUrl: "https://github.com/sam/app.git",
        runtime: "node",
        port: 3000,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning()
      .then((r) => r[0])
  ).id;
});
afterAll(async () => {
  await ctx.cleanup();
});

describe("grouping a crash loop that systemd gave up on", () => {
  it("keys on the app's output, not on systemd's closing lines", () => {
    const lines = [
      `${at(1)}host node[41]: Error: database is locked`,
      `${at(2)}host systemd[1]: egg-app.service: Failed with result 'exit-code'.`,
      `${at(3)}host systemd[1]: Stopped egg-app.service - Egg app.`,
      `${at(4)}host systemd[1]: egg-app.service: Start request repeated too quickly.`,
      `${at(5)}host systemd[1]: Failed to start egg-app.service - Egg app.`,
    ];
    expect(pickErrorLine(lines, "start_limit")).toBe(lines[0]);
  });
});

describe("detectCrashFromJournal", () => {
  it("sees the kernel's OOM kill and systemd's oom-kill result", () => {
    const lines = [
      `${at(1)}app booted`,
      `${at(2)}node: events.js:377 throw er; // Unhandled 'error' event`,
      `${at(3)}Out of memory: Killed process 4321 (node) total-vm:1024000kB, anon-rss:512000kB`,
      `${at(3)}egg-app.service: Main process exited, code=killed, status=9/KILL`,
      `${at(3)}egg-app.service: Failed with result 'oom-kill'.`,
    ];
    expect(detectCrashFromJournal(lines)).toMatchObject({
      kind: "oom_kill",
      result: "oom-kill",
      exitSignal: 9,
      lineIndex: 4,
    });
  });

  it("reads a cgroup memory kill written without a unit prefix", () => {
    const lines = [`${at(1)}something`, `${at(2)}Memory cgroup out of memory: Killed process 777 (python3).`];
    expect(detectCrashFromJournal(lines)).toMatchObject({ kind: "oom_kill", lineIndex: 1 });
  });

  it("reads an exit code, a signal and a start limit", () => {
    expect(detectCrashFromJournal(occurrence().outputLines)).toMatchObject({ kind: "exit_code", exitCode: 1, result: "exit-code" });
    expect(
      detectCrashFromJournal([
        `${at(1)}egg-app.service: Main process exited, code=killed, status=15/TERM`,
        `${at(1)}egg-app.service: Failed with result 'signal'.`,
      ])
    ).toMatchObject({ kind: "signal", exitSignal: 15 });
    expect(
      detectCrashFromJournal([
        `${at(1)}egg-app.service: Start request repeated too quickly.`,
        `${at(1)}egg-app.service: Failed with result 'start-limit-hit'.`,
      ])
    ).toMatchObject({ kind: "start_limit", result: "start-limit-hit" });
  });

  it("takes the newest crash when the window holds several", () => {
    const lines = [
      `${at(1)}egg-app.service: Main process exited, code=exited, status=1/FAILURE`,
      `${at(2)}egg-app.service: Failed with result 'exit-code'.`,
      `${at(3)}Out of memory: Killed process 4321 (node)`,
      `${at(3)}egg-app.service: Failed with result 'oom-kill'.`,
    ];
    expect(detectCrashFromJournal(lines)).toMatchObject({ kind: "oom_kill", lineIndex: 3 });
  });

  it("says no when the window shows nothing failed", () => {
    expect(detectCrashFromJournal([])).toBeNull();
    expect(detectCrashFromJournal([`${at(1)}listening on port 3000`])).toBeNull();
    expect(
      detectCrashFromJournal([`${at(1)}egg-app.service: Main process exited, code=exited, status=0/SUCCESS`])
    ).toBeNull();
  });
});

describe("journalTimestamp", () => {
  it("reads short-iso stamps with or without a colon in the offset", () => {
    expect(journalTimestamp(`${at(9)}egg-app.service: Failed with result 'exit-code'.`)).toEqual(
      new Date("2026-12-01T10:00:09.123456Z")
    );
    expect(journalTimestamp("2026-12-01T10:00:09+00:00 rest")).toEqual(new Date("2026-12-01T10:00:09Z"));
    expect(journalTimestamp("2026-12-01T10:00:09 UTC rest")).toEqual(new Date("2026-12-01T10:00:09Z"));
  });

  it("says no for lines without a readable stamp", () => {
    expect(journalTimestamp(undefined)).toBeNull();
    expect(journalTimestamp("Dec 01 10:00:09 egg-app.service: died")).toBeNull();
    expect(journalTimestamp("2026-99-99T99:99:99+0000 nonsense")).toBeNull();
  });
});

describe("boundCrashOutput", () => {
  it("keeps the final lines and reports truncation", () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`);
    const out = boundCrashOutput(lines);
    const kept = out.text.split("\n");
    expect(kept).toHaveLength(40);
    expect(kept[0]).toBe("line 10");
    expect(kept[39]).toBe("line 49");
    expect(out.truncated).toBe(true);
  });

  it("stops at the byte budget and strips escapes and control bytes", () => {
    const lines = ["\u001b[31mred\u001b[0m crash", `x\u0007y`.repeat(1) + " tail"];
    const out = boundCrashOutput(lines);
    expect(out.text).toBe("red crash\nx y tail");
    expect(out.truncated).toBe(false);

    const big = Array.from({ length: 20 }, () => "b".repeat(1000));
    const bounded = boundCrashOutput(big);
    expect(Buffer.byteLength(bounded.text, "utf8")).toBeLessThanOrEqual(8 * 1024);
    expect(bounded.truncated).toBe(true);
  });

  it("caps one enormous line", () => {
    const out = boundCrashOutput(["a".repeat(5000)]);
    expect(out.text).toHaveLength(2000);
    expect(out.truncated).toBe(true);
  });
});

describe("normalizeErrorLine and crashGroupKey", () => {
  it("makes the same crash keep one shape across occurrences", () => {
    const first = normalizeErrorLine("2026-12-01T10:00:00+0000 Error: Cannot find module 'left-pad'");
    const second = normalizeErrorLine("2026-12-02T23:59:59.999+0000 error: cannot find module 'left-pad'");
    expect(first).toBe(second);
    expect(crashGroupKey("exit_code", first)).toBe(crashGroupKey("exit_code", second));
  });

  it("normalizes away numbers, hex ids and ANSI escapes", () => {
    expect(normalizeErrorLine("\u001b[31mECONNREFUSED 127.0.0.1:5432\u001b[0m")).toBe("econnrefused #.#.#.#:#");
    expect(normalizeErrorLine("worker pid 12345 ab12cd34ef died")).toBe("worker pid # # died");
  });

  it("keeps different failures apart", () => {
    const a = crashGroupKey("exit_code", normalizeErrorLine("Error: Cannot find module 'left-pad'"));
    const b = crashGroupKey("exit_code", normalizeErrorLine("Error: listen EADDRINUSE: address already in use"));
    const c = crashGroupKey("oom_kill", normalizeErrorLine("Out of memory: Killed process 4321 (node)"));
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it("never returns an empty signature", () => {
    expect(normalizeErrorLine("2026-12-01T10:00:00+0000")).toBe("unspecified");
  });
});

describe("pickErrorLine", () => {
  it("takes the app's last output line, not systemd's narration", () => {
    const line = pickErrorLine(occurrence().outputLines, "exit_code");
    expect(line).toBe(`${at(5)}Error: Cannot find module 'left-pad'`);
  });

  it("prefers the kernel's OOM line for an OOM kill", () => {
    const lines = [
      `${at(1)}app booted`,
      `${at(3)}Out of memory: Killed process 4321 (node) total-vm:1024000kB`,
      `${at(3)}egg-app.service: Failed with result 'oom-kill'.`,
    ];
    expect(pickErrorLine(lines, "oom_kill")).toContain("Out of memory");
  });

  it("falls back to systemd's line when nothing else is there", () => {
    const lines = ["", `${at(1)}egg-app.service: Failed with result 'start-limit-hit'.`];
    expect(pickErrorLine(lines, "start_limit")).toContain("start-limit-hit");
  });
});

describe("crashKindFromResult", () => {
  it("maps systemd's results and clean successes to nothing", () => {
    expect(crashKindFromResult("oom-kill", null, null)).toBe("oom_kill");
    expect(crashKindFromResult("exit-code", 3, null)).toBe("exit_code");
    expect(crashKindFromResult("signal", null, 9)).toBe("signal");
    expect(crashKindFromResult("start-limit-hit", null, null)).toBe("start_limit");
    expect(crashKindFromResult("watchdog", null, null)).toBe("unknown");
    expect(crashKindFromResult("success", null, null)).toBeNull();
    expect(crashKindFromResult(null, null, null)).toBeNull();
  });
});

describe("recordCrashEvent", () => {
  beforeEach(async () => {
    await ctx.db.delete(schema.crashEvents).where(eq(schema.crashEvents.projectId, projectId));
  });

  it("groups a recurring crash into one row and increments its count", async () => {
    const first = await recordCrashEvent(occurrence());
    expect(first.count).toBe(1);
    const second = await recordCrashEvent(occurrence());
    expect(second.id).toBe(first.id);
    expect(second.count).toBe(1); // same journal timestamp: the same crash, not a new one
    const later = await recordCrashEvent(
      occurrence({
        outputLines: [
          `${at(5)}Error: Cannot find module 'left-pad'`,
          `${at(30)}egg-app.service: Main process exited, code=exited, status=1/FAILURE`,
          `${at(30)}egg-app.service: Failed with result 'exit-code'.`,
        ],
        at: new Date("2026-12-01T10:00:30Z"),
        restarts: 9,
      })
    );
    expect(later.id).toBe(first.id);
    expect(later.count).toBe(2);
    expect(later.restarts).toBe(9);
    expect(later.firstSeenAt.getTime()).toBe(first.firstSeenAt.getTime());
    expect(later.lastSeenAt.getTime()).toBe(new Date("2026-12-01T10:00:30Z").getTime());
  });

  it("keeps distinct crash shapes in separate rows", async () => {
    const exit = await recordCrashEvent(occurrence());
    const oom = await recordCrashEvent(
      occurrence({
        kind: "oom_kill",
        result: "oom-kill",
        exitCode: null,
        exitSignal: 9,
        outputLines: [
          `${at(2)}app booted`,
          `${at(3)}Out of memory: Killed process 4321 (node)`,
          `${at(3)}egg-app.service: Failed with result 'oom-kill'.`,
        ],
        at: new Date("2026-12-01T10:00:03Z"),
      })
    );
    expect(oom.id).not.toBe(exit.id);
    expect(oom.kind).toBe("oom_kill");
    expect((await ctx.db.select().from(schema.crashEvents)).length).toBe(2);
  });

  it("bounds the snapshot it stores", async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `${at(i % 60)}repeated app output ${i}`);
    lines.push(`${at(59)}egg-app.service: Main process exited, code=exited, status=1/FAILURE`);
    lines.push(`${at(59)}egg-app.service: Failed with result 'exit-code'.`);
    const row = await recordCrashEvent(occurrence({ outputLines: lines }));
    const kept = row.output.split("\n");
    expect(kept.length).toBeLessThanOrEqual(40);
    expect(Buffer.byteLength(row.output, "utf8")).toBeLessThanOrEqual(8 * 1024);
    expect(row.outputTruncated).toBe(true);
    expect(kept[kept.length - 1]).toContain("Failed with result 'exit-code'");
  });

  it("records a probe-time failure once, without inflating on repeats", async () => {
    const probeOnly = occurrence({ at: null, outputLines: [] });
    const first = await recordCrashEvent(probeOnly);
    expect(first.count).toBe(1);
    const again = await recordCrashEvent(probeOnly);
    expect(again.id).toBe(first.id);
    expect(again.count).toBe(1);
  });
});

describe("captureCrashEventSafe", () => {
  it("never throws, even when the write cannot happen", async () => {
    await expect(captureCrashEventSafe(occurrence({ projectId: "no-such-project", outputLines: [] }))).resolves.toBeUndefined();
  });
});
