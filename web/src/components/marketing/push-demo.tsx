"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { DeploymentsView } from "@/components/deployments-view";
import { Button } from "@/components/ui/button";
import { motionReduced } from "@/lib/motion";
import { HOME_FACTS } from "./home-facts";
import type { DeploymentView } from "@/server/queries";

/**
 * The homepage's product window: the app's own deployments list, driven by two buttons that play a push.
 *
 * Everything here is made up and runs in the browser alone: no request is sent and nothing is stored.
 * A push adds a row that builds and goes live; a broken push adds a row that never answers on its port,
 * so the previous release is put back, which is what the product does (the wait is HOME_FACTS.healthWaitSeconds).
 * The list stays five rows tall, so the page below the window never moves.
 */

const PORT = HOME_FACTS.defaultPort;
const WAIT = HOME_FACTS.healthWaitSeconds;
const ROWS = 5;

const base = {
  projectId: "demo",
  projectSlug: "hackatime-stats",
  projectName: "hackatime-stats",
  // The demo must not link out.
  repo: null,
  source: "webhook",
  author: "sam-r",
  cleanedUp: false,
  pr: null,
  error: null,
  createdAt: "2026-11-04T10:00:00.000Z",
} as const;

type Release = { sha: string; message: string };

function released(
  id: string,
  { sha, message }: Release,
  age: string,
  duration: string,
  extra: Partial<DeploymentView> = {},
): DeploymentView {
  return {
    ...base,
    id,
    env: "production",
    state: "ready",
    rawState: "ready",
    branch: "main",
    sha: `${sha}e2`,
    commit: message,
    age,
    duration,
    durationMs: null,
    port: PORT,
    isCurrent: false,
    ...extra,
  };
}

/** What the list shows before anyone presses a button. The last three are production releases, the live one first. */
const START: DeploymentView[] = [
  released("d1", { sha: "e90a1c3", message: "Add a weekly chart to the summary" }, "40m ago", "31s", {
    env: "preview",
    branch: "feat/weekly-chart",
    port: HOME_FACTS.previewPortMin,
  }),
  released("d2", { sha: "7c2f9ab", message: "Fix timezone offset in weekly summary" }, "2h ago", "48s", { isCurrent: true }),
  released("d3", { sha: "5e1b803", message: "Cache the leaderboard query" }, "1d ago", "41s"),
  released("d4", { sha: "2a94d7c", message: "Bump dependencies" }, "2d ago", "39s"),
  released("d5", { sha: "c03f6e1", message: "Add the CSV export button" }, "3d ago", "44s"),
];

/** The commits a push cycles through, so pressing the button again is a different commit. */
const PUSHES: Release[] = [
  { sha: "a3d19e5", message: "Show the streak on the profile" },
  { sha: "f10b6c2", message: "Handle empty weeks in the summary" },
  { sha: "0e7a4d9", message: "Add dark mode to the charts" },
  { sha: "b82c0f3", message: "Speed up the leaderboard" },
];
const BROKEN: Release = { sha: "d4e0b17", message: "Rename the PORT variable" };

type Line = { id: number; at: string; level: "info" | "warn" | "error"; message: string };

/** The log of the release that is live when the page opens. */
const FIRST_LOG: Line[] = [
  [0, "info", "Cloning github.com/sam-r/hackatime-stats (branch main)"],
  [1.4, "info", "Commit 7c2f9ab: Fix timezone offset in weekly summary"],
  [16.1, "info", "Packed release: 3.9 MB"],
  [18.7, "info", "Checksum verified"],
  [19.9, "info", `Switched to release 7c2f9ab and restarted`],
  [22.6, "info", `Health check passed on port ${PORT}`],
].map(([s, level, message], i) => ({ id: i, at: clock(s as number), level: level as Line["level"], message: message as string }));

/** A made-up wall clock, so the log reads like the app's: 10:02:11.204 and on. */
function clock(seconds: number): string {
  const total = 10 * 3600 + 2 * 60 + 11.204 + seconds;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number, w = 2) => String(Math.floor(n)).padStart(w, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad((s % 1) * 1000, 3)}`;
}

/** One beat: `after` ms of waiting since the last one, and `t` seconds on the made-up clock of the log. */
type Plan = {
  after: number;
  t: number;
  patch?: (rows: DeploymentView[]) => DeploymentView[];
  line?: [Line["level"], string];
  status?: string;
};

/** The beats of a push, each `after` that many milliseconds from the last. */
function planFor(release: Release, ok: boolean): Plan[] {
  const sha = release.sha;
  // Made once, not inside the updater: React may call an updater twice, and the row must keep one id.
  const fresh = released(`p-${sha}-${Date.now()}`, release, "just now", "In progress", {
    state: "building",
    rawState: "building",
  });
  const building = (rows: DeploymentView[]) => [fresh, ...rows].slice(0, ROWS);
  const settle = (next: Partial<DeploymentView>, goesLive: boolean) => (rows: DeploymentView[]) =>
    rows.map((r, i) =>
      i === 0 ? { ...r, ...next } : goesLive && r.isCurrent && r.env === "production" ? { ...r, isCurrent: false } : r,
    );

  const lead: Plan[] = [
    { after: 0, t: 0, patch: building, line: ["info", "Cloning github.com/sam-r/hackatime-stats (branch main)"], status: `Pushed ${sha}. Building.` },
    { after: 520, t: 1.4, line: ["info", `Commit ${sha}: ${release.message}`] },
    { after: 620, t: 3.1, line: ["info", "Installing dependencies"] },
    { after: 620, t: 9.8, line: ["info", "Running the build"] },
    { after: 560, t: 16.1, line: ["info", "Packed release: 3.8 MB"] },
    { after: 420, t: 18.7, line: ["info", "Checksum verified"] },
    { after: 420, t: 19.9, line: ["info", `Switched to release ${sha} and restarted`] },
  ];
  if (ok) {
    return [
      ...lead,
      {
        after: 700,
        t: 22.6,
        line: ["info", `Health check passed on port ${PORT}`],
        patch: settle({ state: "ready", rawState: "ready", isCurrent: true, duration: "41s" }, true),
        status: `${sha} is live on your Nest.`,
      },
    ];
  }
  return [
    ...lead,
    { after: 800, t: 19.9 + WAIT, line: ["error", `No healthy response on port ${PORT} after ${WAIT}s`] },
    { after: 520, t: 19.9 + WAIT + 0.03, line: ["warn", "Reverting to the previous release"] },
    {
      after: 620,
      t: 19.9 + WAIT + 3.4,
      line: ["info", "The previous release is serving traffic again."],
      patch: settle({ state: "error", rawState: "error", isCurrent: false, duration: `${WAIT}s` }, false),
      status: `${sha} did not answer on its port, so the previous release is live again.`,
    },
    { after: 360, t: 19.9 + WAIT + 3.4, line: ["error", "The new release did not become healthy. Your app must listen on PORT and 0.0.0.0."] },
  ];
}

export function PushDemo() {
  const [rows, setRows] = useState(START);
  const [lines, setLines] = useState<Line[]>(FIRST_LOG);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState("");
  const log = useRef<HTMLDivElement>(null);
  const timers = useRef<number[]>([]);
  const pushes = useRef(0);
  const touched = useRef(false);

  const clear = () => {
    timers.current.forEach((t) => window.clearTimeout(t));
    timers.current = [];
  };

  const play = useCallback((ok: boolean) => {
    clear();
    const release = ok ? PUSHES[pushes.current++ % PUSHES.length] : BROKEN;
    const plan = planFor(release, ok);
    const instant = motionReduced();
    setRunning(true);
    setLines([]);
    let at = 0;
    plan.forEach((step, i) => {
      at += instant ? 0 : step.after;
      const run = () => {
        if (step.patch) setRows(step.patch);
        if (step.line) {
          const [level, message] = step.line;
          const stamp = clock(step.t);
          setLines((l) => [...l, { id: l.length, at: stamp, level, message }]);
        }
        if (step.status) setStatus(step.status);
        if (i === plan.length - 1) setRunning(false);
      };
      if (instant) run();
      else timers.current.push(window.setTimeout(run, at));
    });
  }, []);

  // The window plays one push by itself soon after it opens, so the first screen shows the product working.
  // Not under reduced motion, and not once the visitor has pressed a button or scrolled away.
  useEffect(() => {
    if (motionReduced()) return;
    const t = window.setTimeout(() => {
      if (!touched.current && window.scrollY < 240) play(true);
    }, 1500);
    return () => {
      window.clearTimeout(t);
      clear();
    };
  }, [play]);

  // The log follows its newest line, inside its own box: the page itself never scrolls.
  useEffect(() => {
    const el = log.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const pushGood = () => {
    touched.current = true;
    play(true);
  };
  const pushBroken = () => {
    touched.current = true;
    play(false);
  };

  return (
    <div className="eg-window" role="group" aria-label="Sample deployments of hackatime-stats">
      <div className="eg-win-bar">
        <div className="eg-win-title">
          <p className="eg-win-name">hackatime-stats</p>
          <p className="eg-win-sub">Deployments</p>
        </div>
        <div className="eg-win-actions">
          <Button size="default" disabled={running} onClick={pushGood} className="eg-win-btn">
            Push a commit
          </Button>
          <Button size="default" variant="outline" disabled={running} onClick={pushBroken} className="eg-win-btn">
            Push a broken commit
          </Button>
        </div>
      </div>
      <div className="eg-win-body">
        <div className="eg-win-list">
          <DeploymentsView deployments={rows} showProject={false} demo />
        </div>
        <section className="eg-win-log" aria-label="Build output">
          <p className="eg-win-log-head">
            <span>Build output</span>
            <span className="eg-win-log-state" data-running={running ? "" : undefined}>
              {running ? "Running" : "Idle"}
            </span>
          </p>
          <div ref={log} role="log" aria-live="off" tabIndex={0} aria-label="Build lines" className="log-surface eg-win-lines">
            {lines.map((l) => (
              <p key={l.id} className="log-line flex gap-4 whitespace-pre-wrap">
                <span className="tabular shrink-0 text-subtle-foreground">{l.at}</span>
                <span
                  className={
                    l.level === "error"
                      ? "break-all text-[var(--status-error)]"
                      : l.level === "warn"
                        ? "break-all text-warning"
                        : "break-all"
                  }
                >
                  {l.message}
                </span>
              </p>
            ))}
          </div>
        </section>
      </div>
      <p className="sr-only" role="status" aria-live="polite">
        {status}
      </p>
    </div>
  );
}
