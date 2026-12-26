"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { ArrowClockwiseIcon, LockSimpleIcon, PlusIcon, TerminalWindowIcon, XIcon } from "@phosphor-icons/react";
import { api } from "@/components/api";
import { Alert } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { PixelLoader } from "@/components/ui/pixel-loader";
import { Skeleton } from "@/components/ui/skeleton";
import { IdleSkeleton } from "@/components/terminal-skeleton";
import {
  isTerminalOffMessage,
  terminalSessionCheckFailure,
} from "@/components/terminal-session-state";
import type { ScreenEnd, ScreenStatus } from "@/components/terminal-screen";
import { OFF_MESSAGES, PERMISSIONS_HREF } from "@/lib/container-permissions";
import { cn } from "@/lib/utils";

/** xterm touches `window`, so it is only ever loaded in the browser, and only once a terminal is opened. */
const TerminalScreen = dynamic(() => import("@/components/terminal-screen"), {
  ssr: false,
  loading: () => <Skeleton className="h-[clamp(280px,62dvh,720px)] w-full rounded-lg" />,
});

/** Mirrors TERMINAL_LIMITS.maxSessionsPerProject; the server is what enforces it. */
const MAX_TABS = 3;
const FONT_KEY = "egg.terminal.font-size";

/** The saved text size, or the default. Storage can be blocked, which is not an error. */
function savedFontSize(): number {
  try {
    const n = Number(window.localStorage.getItem(FONT_KEY));
    if (Number.isInteger(n) && n >= 10 && n <= 24) return n;
  } catch {
    // Not available.
  }
  return 13;
}

/** What the server returns when a session opens (see terminal.ts SessionInfo). */
type Session = {
  sessionId: string;
  banner: string;
  identity: string | null;
  host: string;
  openedAt: number;
  expiresAt: number;
  idleMs: number;
  maxAgeMs: number;
  serverNow: number;
};

type Phase =
  | { kind: "checking" }
  | { kind: "idle"; resume: Session[] }
  | { kind: "connecting" }
  | { kind: "tabs" }
  | { kind: "error"; message: string }
  | { kind: "off" };

/** One open (or just ended) terminal. */
type Tab = {
  session: Session;
  /** Stays the same for the life of the tab, for labels. */
  number: number;
  resumed: boolean;
  status: ScreenStatus;
  ended: ScreenEnd | null;
  inputProblem: string | null;
  /** When the session ends if nothing more happens, and at the latest; both on this device's clock. */
  deadline: number;
  hardEnd: number;
  retry: number;
};

function newTab(session: Session, number: number, resumed: boolean): Tab {
  const skew = Date.now() - session.serverNow;
  return {
    session,
    number,
    resumed,
    status: { kind: "connecting" },
    ended: null,
    inputProblem: null,
    deadline: session.expiresAt + skew,
    hardEnd: session.openedAt + session.maxAgeMs + skew,
    retry: 0,
  };
}

const END_TEXT: Record<ScreenEnd, { title: string; body: string }> = {
  idle: {
    title: "Terminal closed after a pause",
    body: "It closes after 10 minutes without typing. Anything running in it was stopped.",
  },
  limit: {
    title: "Terminal reached its time limit",
    body: "A terminal closes after 60 minutes, whatever you are doing. Anything running in it was stopped.",
  },
  closed: { title: "Terminal closed", body: "You closed this terminal." },
  "shell-exit": { title: "The shell ended", body: "The shell on your container exited, for example after typing exit." },
  "connection-lost": {
    title: "The connection dropped",
    body: "The connection to your container was lost, so the shell is gone.",
  },
  error: { title: "The terminal stopped", body: "The shell stopped unexpectedly." },
  disabled: {
    title: "The terminal was turned off",
    body: "The terminal was switched off for this server, so the shell was closed.",
  },
  "signed-out": {
    title: "Terminal closed at sign-out",
    body: "A session on your account was signed out, so the shell was closed.",
  },
  gone: { title: "This terminal is no longer open", body: "It was closed or timed out while you were away." },
};

function formatLeft(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/**
 * The Terminal tab. When the owner has the terminal switched off for this
 * server (the default) it only explains that and links to the switch. The
 * server refuses to open a terminal in that state too, so this is a courtesy,
 * not the protection.
 */
export function TerminalView({
  projectId,
  projectName,
  host,
  enabled = false,
}: {
  projectId: string;
  projectName: string;
  host: string;
  /** Whether the terminal is switched on for this project's server. */
  enabled?: boolean;
}) {
  if (!enabled) return <TerminalOff />;
  return <TerminalSession projectId={projectId} projectName={projectName} host={host} />;
}

function TerminalOff({ className }: { className?: string }) {
  return (
    <section
      aria-labelledby="terminal-off"
      className={cn("rounded-lg bg-card shadow-border-small", className)}
    >
      <div className="p-5">
        <div className="flex items-start gap-3">
          <LockSimpleIcon aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <h2 id="terminal-off" className="text-title-2">
              {OFF_MESSAGES.terminal}
            </h2>
            <p className="mt-1 max-w-[62ch] text-muted-foreground">
              The terminal is a shell on your container that runs as root, so it stays off until you turn it on.
              You do that for each server in Account, under Container permissions.
            </p>
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 rounded-b-lg border-t bg-background-subtle px-5 py-3">
        <Link href={PERMISSIONS_HREF} className={cn(buttonVariants({ size: "lg" }), "max-sm:w-full")}>
          Go to Account
        </Link>
      </div>
    </section>
  );
}

function TerminalSession({
  projectId,
  projectName,
  host,
}: {
  projectId: string;
  projectName: string;
  host: string;
}) {
  const base = `/api/projects/${encodeURIComponent(projectId)}/terminal`;
  const [phase, setPhase] = useState<Phase>({ kind: "checking" });
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);
  const [fontSize, setFontSize] = useState(savedFontSize);
  const [fullScreen, setFullScreen] = useState(false);
  const [now, setNow] = useState(0);
  const closeRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const counter = useRef(0);

  useEffect(() => {
    let cancelled = false;
    async function loadSession() {
      try {
        const { sessions } = await api<{ sessions: Session[] }>(base);
        if (!cancelled) setPhase({ kind: "idle", resume: sessions });
      } catch (error) {
        if (cancelled) return;
        setPhase(terminalSessionCheckFailure(error));
      }
    }
    void loadSession();
    return () => {
      cancelled = true;
    };
  }, [base]);

  const patch = useCallback((sessionId: string, change: Partial<Tab>) => {
    setTabs((list) => list.map((t) => (t.session.sessionId === sessionId ? { ...t, ...change } : t)));
  }, []);

  const show = useCallback((list: Tab[], id: string) => {
    setNow(Date.now());
    setTabs(list);
    setActiveId(id);
    setCloseError(null);
    setPhase({ kind: "tabs" });
  }, []);

  /** Open a shell, as the first terminal or as another tab. `replace` is an ended tab it takes over from. */
  const open = useCallback(
    async (replace?: string) => {
      const first = tabs.length === 0;
      if (first) setPhase({ kind: "connecting" });
      setOpening(true);
      setCloseError(null);
      try {
        const session = await api<Session>(base, { method: "POST", body: {} });
        counter.current += 1;
        const tab = newTab(session, counter.current, false);
        setTabs((list) => [...list.filter((t) => t.session.sessionId !== replace), tab]);
        setActiveId(session.sessionId);
        setNow(Date.now());
        setPhase({ kind: "tabs" });
      } catch (e) {
        const text = e instanceof Error ? e.message : "Could not open a terminal.";
        if (isTerminalOffMessage(text)) setPhase({ kind: "off" });
        else if (first) setPhase({ kind: "error", message: text });
        else setCloseError(text);
      } finally {
        setOpening(false);
      }
    },
    [base, tabs.length]
  );

  const resume = (sessions: Session[]) => {
    const list = sessions.map((session) => {
      counter.current += 1;
      return newTab(session, counter.current, true);
    });
    show(list, list[0].session.sessionId);
  };

  /** End a session on the server. True when nothing is left there to resume. */
  const closeOnServer = useCallback(
    async (sessionId: string): Promise<"closed" | "gone" | null> => {
      try {
        await api(`${base}/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
        return "closed";
      } catch (e) {
        const message = e instanceof Error ? e.message : "Could not close the terminal.";
        if (/not found/i.test(message)) return "gone";
        setCloseError(message);
        return null;
      }
    },
    [base]
  );

  const removeTab = (sessionId: string) => {
    const at = tabs.findIndex((t) => t.session.sessionId === sessionId);
    const rest = tabs.filter((t) => t.session.sessionId !== sessionId);
    setTabs(rest);
    setActiveId(rest[Math.min(at, rest.length - 1)]?.session.sessionId ?? null);
  };

  const closeTab = async (sessionId: string) => {
    setBusy(true);
    setCloseError(null);
    const result = await closeOnServer(sessionId);
    setBusy(false);
    if (!result) return;
    // The last terminal says that it closed; one of several just goes away.
    if (tabs.length > 1) removeTab(sessionId);
    else patch(sessionId, { ended: result });
  };

  // The countdown only runs while a terminal is shown.
  const hasTabs = phase.kind === "tabs";
  useEffect(() => {
    if (!hasTabs) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasTabs]);

  const activeTab = tabs.find((t) => t.session.sessionId === activeId) ?? tabs[0];

  // After a terminal goes away, put keyboard focus on what replaced it.
  const settled = phase.kind === "error" || (phase.kind === "tabs" && !!activeTab?.ended);
  useEffect(() => {
    if (settled) headingRef.current?.focus();
  }, [settled, activeId]);

  // Full screen covers the page, so the page behind must not scroll; a phone's keyboard shrinks what is visible.
  const covering = fullScreen && phase.kind === "tabs" && !activeTab?.ended;
  useEffect(() => {
    if (!covering) return;
    const box = boxRef.current;
    const viewport = window.visualViewport;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const fit = () => {
      if (box && viewport) box.style.height = `${viewport.height}px`;
    };
    fit();
    viewport?.addEventListener("resize", fit);
    return () => {
      viewport?.removeEventListener("resize", fit);
      if (box) box.style.height = "";
      document.body.style.overflow = overflow;
    };
  }, [covering]);

  const onFontSize = useCallback((size: number) => {
    setFontSize(size);
    try {
      window.localStorage.setItem(FONT_KEY, String(size));
    } catch {
      // Not saved, still applied.
    }
  }, []);
  const onLeave = useCallback(() => closeRef.current?.focus(), []);

  // ---------------------------------------------------------------- idle

  if (phase.kind === "checking") {
    return (
      <div role="status" aria-busy="true">
        <span className="sr-only">Checking for an open terminal…</span>
        <IdleSkeleton />
      </div>
    );
  }

  if (phase.kind === "off") return <TerminalOff />;

  if (phase.kind === "idle" || phase.kind === "connecting") {
    const waiting = phase.kind === "idle" ? phase.resume : [];
    return (
      <OpenCard
        host={host}
        projectName={projectName}
        resume={waiting.length}
        connecting={phase.kind === "connecting"}
        busy={busy}
        onOpen={() => void open()}
        onResume={() => resume(waiting)}
        onCloseOld={async () => {
          setBusy(true);
          setCloseError(null);
          const left: Session[] = [];
          // A terminal that could not be closed still exists, so keep Resume and the error message.
          for (const s of waiting) if (!(await closeOnServer(s.sessionId))) left.push(s);
          setPhase({ kind: "idle", resume: left });
          setBusy(false);
        }}
        error={closeError}
      />
    );
  }

  if (phase.kind === "error" || !activeTab) {
    return (
      <EndCard
        headingRef={headingRef}
        title="The terminal could not be opened"
        body={phase.kind === "error" ? phase.message : "No terminal is open."}
        action="Try again"
        onAction={() => void open()}
      />
    );
  }

  // ---------------------------------------------------------------- live

  const { session, status } = activeTab;
  const remaining = Math.max(0, activeTab.deadline - now);
  const atHardLimit = Math.abs(activeTab.deadline - activeTab.hardEnd) < 1000;
  const closingSoon = !activeTab.ended && remaining > 0 && remaining < 60_000;
  const running = tabs.filter((t) => !t.ended).length;
  const statusText: Record<ScreenStatus["kind"], string> = {
    connecting: "Connecting…",
    live: session.identity ? `Connected as ${session.identity}` : "Connected",
    reconnecting: "Reconnecting…",
    offline: "Offline. Waiting for your network…",
    disconnected: "Disconnected",
  };
  const ending = activeTab.ended ? END_TEXT[activeTab.ended] : null;

  return (
    <div
      ref={boxRef}
      className={cn(covering ? "fixed inset-x-0 top-0 z-[calc(var(--z-toast)-1)] flex h-dvh flex-col gap-2 overflow-hidden bg-background p-2" : "space-y-3")}
    >
      <p className="sr-only" role="status" aria-live="polite">
        {activeTab.ended ? "" : status.kind === "live" ? "Terminal connected." : statusText[status.kind]}
      </p>

      {covering ? null : (
        <Alert tone="warning">
          <strong className="font-medium">This is a shell on your Nest container.</strong> Commands run for
          real.
        </Alert>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div role="tablist" aria-label="Terminals" className="flex flex-wrap items-center gap-1">
          {tabs.map((t, i) => {
            const selected = t.session.sessionId === session.sessionId;
            return (
              <Button
                key={t.session.sessionId}
                id={`terminal-tab-${t.number}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`terminal-panel-${t.number}`}
                tabIndex={selected ? 0 : -1}
                variant={selected ? "secondary" : "ghost"}
                onClick={() => setActiveId(t.session.sessionId)}
                onKeyDown={(e) => {
                  const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
                  if (!step) return;
                  e.preventDefault();
                  const next = tabs[(i + step + tabs.length) % tabs.length];
                  setActiveId(next.session.sessionId);
                  document.getElementById(`terminal-tab-${next.number}`)?.focus();
                }}
              >
                <TerminalWindowIcon aria-hidden="true" data-icon="inline-start" />
                Terminal {t.number}
                {t.ended ? " (ended)" : ""}
              </Button>
            );
          })}
        </div>
        <Button
          type="button"
          variant="outline"
          loading={opening}
          disabled={running >= MAX_TABS}
          title={running >= MAX_TABS ? `A project can have ${MAX_TABS} terminals at once.` : undefined}
          onClick={() => void open(activeTab.ended ? session.sessionId : undefined)}
        >
          <PlusIcon aria-hidden="true" data-icon="inline-start" />
          New terminal
        </Button>
      </div>

      {activeTab.ended ? null : (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
          <div className="min-w-0">
            <p className="flex flex-wrap items-center gap-x-2 font-medium">
              {status.kind === "live" ? (
                <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-ready" />
              ) : status.kind === "disconnected" || status.kind === "offline" ? (
                <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-muted-foreground" />
              ) : (
                <PixelLoader size="sm" />
              )}
              {statusText[status.kind]}
              <span className="font-normal text-muted-foreground">on {session.host}</span>
            </p>
            {covering ? null : <p className="text-sm text-muted-foreground">{session.banner}</p>}
          </div>
          <div className="flex items-center gap-3 max-sm:w-full max-sm:justify-between">
            <p className="text-sm text-muted-foreground">
              Time left <span className="font-mono text-foreground tabular-nums">{formatLeft(remaining)}</span>
            </p>
            <Button
              ref={closeRef}
              type="button"
              size="lg"
              variant="outline"
              loading={busy}
              onClick={() => void closeTab(session.sessionId)}
            >
              <XIcon aria-hidden="true" data-icon="inline-start" />
              Close terminal
            </Button>
          </div>
        </div>
      )}

      {closingSoon ? (
        <Alert tone="info" role="status">
          This terminal closes in under a minute.{" "}
          {atHardLimit ? "It is reaching the 60 minute limit." : "Type something to keep it open."}
        </Alert>
      ) : null}
      {closeError ? <Alert tone="error" role="alert">{closeError}</Alert> : null}
      {!activeTab.ended && status.kind === "disconnected" ? (
        <Alert tone="error" role="alert">
          {status.message}{" "}
          <Button type="button" variant="outline" onClick={() => patch(session.sessionId, { retry: activeTab.retry + 1 })}>
            <ArrowClockwiseIcon aria-hidden="true" data-icon="inline-start" />
            Reconnect
          </Button>
        </Alert>
      ) : null}
      {!activeTab.ended && activeTab.inputProblem ? (
        <Alert tone="error" role="alert">{activeTab.inputProblem}</Alert>
      ) : null}

      {tabs.map((t) => {
        const id = t.session.sessionId;
        const selected = id === session.sessionId;
        return (
          <div
            key={id}
            id={`terminal-panel-${t.number}`}
            role="tabpanel"
            aria-labelledby={`terminal-tab-${t.number}`}
            className={cn(!selected && "hidden", selected && covering && "flex min-h-0 flex-1 flex-col")}
          >
            {t.ended ? null : (
              <TerminalScreen
                projectId={projectId}
                sessionId={id}
                label={`Terminal ${t.number} on ${t.session.host}`}
                active={selected}
                resumed={t.resumed}
                retry={t.retry}
                fontSize={fontSize}
                onFontSize={onFontSize}
                fullScreen={covering && selected}
                onFullScreen={setFullScreen}
                onEnd={(reason) => patch(id, { ended: reason })}
                onStatus={(next) => patch(id, { status: next })}
                onDeadline={(deadline) => patch(id, { deadline })}
                onInputProblem={(inputProblem) => patch(id, { inputProblem })}
                onLeave={onLeave}
              />
            )}
          </div>
        );
      })}

      {ending ? (
        <EndCard
          headingRef={headingRef}
          title={ending.title}
          body={ending.body}
          action={activeTab.ended === "idle" || activeTab.ended === "limit" ? "Reopen terminal" : "Open a new terminal"}
          onAction={() => void open(session.sessionId)}
          onDismiss={tabs.length > 1 ? () => removeTab(session.sessionId) : undefined}
        />
      ) : covering ? null : (
        <p className="max-w-[80ch] text-sm text-muted-foreground">
          The terminal takes every key while it has focus, including Tab. To leave it from the keyboard,
          press Escape, then Tab: focus moves to Close terminal. Copy with Ctrl+Shift+C, paste with Ctrl+V,
          search with Ctrl+Shift+F. Leaving this page keeps the terminal open until it times out, and you can
          resume it here.
        </p>
      )}
    </div>
  );
}

function EndCard({
  headingRef,
  title,
  body,
  action,
  onAction,
  onDismiss,
}: {
  headingRef: React.Ref<HTMLHeadingElement>;
  title: string;
  body: string;
  action: string;
  onAction: () => void;
  onDismiss?: () => void;
}) {
  return (
    <section aria-labelledby="terminal-end" className="rounded-lg bg-card p-5 shadow-border-small">
      <h2 id="terminal-end" ref={headingRef} tabIndex={-1} className="text-title-2 outline-none">
        {title}
      </h2>
      <p className="mt-1 max-w-[60ch] text-muted-foreground">{body}</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button size="lg" onClick={onAction}>
          <ArrowClockwiseIcon aria-hidden="true" data-icon="inline-start" />
          {action}
        </Button>
        {onDismiss ? (
          <Button size="lg" variant="outline" onClick={onDismiss}>
            Close tab
          </Button>
        ) : null}
      </div>
    </section>
  );
}

function OpenCard({
  host,
  projectName,
  resume,
  connecting,
  busy,
  onOpen,
  onResume,
  onCloseOld,
  error,
}: {
  host: string;
  projectName: string;
  /** How many terminals are already open for this project. */
  resume: number;
  connecting: boolean;
  busy: boolean;
  onOpen: () => void;
  onResume: () => void;
  onCloseOld: () => void;
  error: string | null;
}) {
  return (
    <section aria-labelledby="terminal-open" className="rounded-lg bg-card shadow-border-small">
      <div className="p-5">
        <h2 id="terminal-open" className="text-title-2">
          {resume > 1 ? `${resume} terminals are already open` : resume ? "A terminal is already open" : `Open a terminal on ${host}`}
        </h2>
        <p className="mt-1 max-w-[62ch] text-muted-foreground">
          {resume
            ? `You left ${resume > 1 ? "terminals" : "a terminal"} open for ${projectName}. Pick up where you left off, or close ${resume > 1 ? "them" : "it"}.`
            : `A live shell on your Nest container, starting in the folder for ${projectName}. Commands run for real, as root or whichever user Nest gives this container. The terminal tells you which once it connects.`}
        </p>
        <ul className="mt-4 max-w-[62ch] list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          <li>It closes after 10 minutes without typing, or after 60 minutes in total.</li>
          <li>A project can have up to {MAX_TABS} terminals at once, in tabs.</li>
          <li>Egg records when a terminal opens and closes. It never records what you type or see.</li>
        </ul>
        {error ? (
          <Alert tone="error" role="alert" className="mt-4">
            {error}
          </Alert>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2 rounded-b-lg border-t bg-background-subtle px-5 py-3">
        {resume ? (
          <>
            <Button size="lg" onClick={onResume}>
              <TerminalWindowIcon aria-hidden="true" data-icon="inline-start" />
              {resume > 1 ? "Resume terminals" : "Resume terminal"}
            </Button>
            <Button size="lg" variant="outline" loading={busy} onClick={onCloseOld}>
              {resume > 1 ? "Close them" : "Close it"}
            </Button>
          </>
        ) : (
          <Button size="lg" loading={connecting} onClick={onOpen}>
            <TerminalWindowIcon aria-hidden="true" data-icon="inline-start" />
            {connecting ? "Connecting…" : "Open terminal"}
          </Button>
        )}
      </div>
    </section>
  );
}
