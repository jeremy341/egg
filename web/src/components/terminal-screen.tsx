"use client";

import "@xterm/xterm/css/xterm.css";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ITheme, Terminal } from "@xterm/xterm";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  ArrowsInIcon,
  ArrowsOutIcon,
  ClipboardTextIcon,
  CopyIcon,
  MagnifyingGlassIcon,
  MinusIcon,
  PlusIcon,
  XIcon,
} from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { copyToClipboard, pasteFromClipboard } from "@/components/terminal-clipboard";
import { cursorKey, withCtrl, type ArrowKey } from "@/components/terminal-keys";
import { findMatches } from "@/components/terminal-search";
import { motionReduced } from "@/lib/motion";
import { cn } from "@/lib/utils";

/**
 * The xterm.js screen for one terminal session. Loaded on the client only
 * (terminal-view.tsx imports it with ssr: false); it owns the xterm instance,
 * the output stream (Server-Sent Events, see the stream route), the input
 * queue and the window size. It does not decide when a session starts or
 * ends: it reports what happens through callbacks.
 *
 * A screen stays mounted while another tab is shown, so its scrollback is kept,
 * but only the active one holds a stream open: browsers allow few connections
 * to one site over HTTP/1.1. On return it asks for what it missed.
 */

export type ScreenEnd =
  | "closed"
  | "idle"
  | "limit"
  | "shell-exit"
  | "connection-lost"
  | "error"
  | "disabled"
  | "signed-out"
  | "gone";

export type ScreenStatus =
  | { kind: "connecting" }
  | { kind: "live" }
  | { kind: "reconnecting" }
  | { kind: "offline" }
  /** Gave up, or was refused. The shell may still be running. */
  | { kind: "disconnected"; message: string };

export const FONT_SIZE = { min: 10, max: 24, initial: 13 } as const;

export type TerminalScreenProps = {
  projectId: string;
  sessionId: string;
  label: string;
  /** Shown now. A hidden screen stops streaming. */
  active: boolean;
  /** Opened by resuming an older session, so the replay is history rather than new output. */
  resumed: boolean;
  fontSize: number;
  onFontSize: (size: number) => void;
  fullScreen: boolean;
  onFullScreen: (on: boolean) => void;
  /** Change this number to try the stream again. */
  retry: number;
  /** The session is over (the server said so, or it no longer exists). */
  onEnd: (reason: ScreenEnd) => void;
  onStatus: (status: ScreenStatus) => void;
  /** Client-clock time (ms) the session ends if nothing more happens. */
  onDeadline: (at: number) => void;
  /** Input could not be delivered (message) or went through again (null). */
  onInputProblem: (message: string | null) => void;
  /** Keyboard escape hatch: Escape then Tab. */
  onLeave: () => void;
};

const MIN_COLS = 20;
const MAX_COLS = 400;
const MIN_ROWS = 5;
const MAX_ROWS = 200;
/** Characters per input request; 2000 UTF-16 units are at most 6 KB, under the 8 KB server cap. */
const INPUT_CHUNK = 2000;
const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 8000];
/** The server pings every 15 seconds, so this long without a byte means the connection is dead. */
const SILENT_STREAM_MS = 40_000;
const ESCAPE_TAB_WINDOW_MS = 800;
const SIGNED_OUT = "You are signed out. Reload the page and sign in again.";

const FONT_FAMILY =
  'ui-monospace, "Cascadia Mono", "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace';

// ANSI colours chosen for contrast on the page background in each theme.
const ANSI_LIGHT = {
  black: "#24292f",
  red: "#cf222e",
  green: "#116329",
  yellow: "#7d4e00",
  blue: "#0550ae",
  magenta: "#8250df",
  cyan: "#1b7c83",
  white: "#6e7781",
  brightBlack: "#57606a",
  brightRed: "#a40e26",
  brightGreen: "#1a7f37",
  brightYellow: "#9a6700",
  brightBlue: "#0969da",
  brightMagenta: "#6639ba",
  brightCyan: "#3192aa",
  brightWhite: "#424a53",
};
const ANSI_DARK = {
  black: "#484f58",
  red: "#ff7b72",
  green: "#3fb950",
  yellow: "#d29922",
  blue: "#58a6ff",
  magenta: "#bc8cff",
  cyan: "#39c5cf",
  white: "#b1bac4",
  brightBlack: "#6e7681",
  brightRed: "#ffa198",
  brightGreen: "#56d364",
  brightYellow: "#e3b341",
  brightBlue: "#79c0ff",
  brightMagenta: "#d2a8ff",
  brightCyan: "#56d4dd",
  brightWhite: "#f0f6fc",
};

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Resolve a CSS variable to a computed colour string the terminal can parse. */
function resolveColor(host: HTMLElement, variable: string, fallback: string): string {
  const probe = document.createElement("span");
  probe.style.color = `var(${variable})`;
  probe.style.display = "none";
  host.appendChild(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value && value !== "" ? value : fallback;
}

function readTheme(host: HTMLElement): ITheme {
  const dark = document.documentElement.classList.contains("dark");
  const background = resolveColor(host, "--background", dark ? "#0a0a0a" : "#ffffff");
  const foreground = resolveColor(host, "--foreground", dark ? "#ededed" : "#171717");
  const rgb = /rgba?\((\d+)[ ,]+(\d+)[ ,]+(\d+)/.exec(foreground);
  const selectionBackground = rgb
    ? `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, 0.25)`
    : dark
      ? "rgba(237, 237, 237, 0.25)"
      : "rgba(23, 23, 23, 0.25)";
  return {
    background,
    foreground,
    cursor: foreground,
    cursorAccent: background,
    selectionBackground,
    ...(dark ? ANSI_DARK : ANSI_LIGHT),
  };
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

type Controls = {
  send: (data: string) => void;
  cursor: (key: ArrowKey, ctrl: boolean) => void;
  copy: () => void;
  paste: () => void;
  focus: () => void;
  setFontSize: (size: number) => void;
  /** Start or stop the output stream. */
  stream: (on: boolean) => void;
  /** Select the next match going up (-1) or down (1). Returns "3 of 12". */
  find: (query: string, step: -1 | 1) => string;
};

export default function TerminalScreen(props: TerminalScreenProps) {
  const { projectId, sessionId, active, fontSize, retry, fullScreen } = props;
  const hostRef = useRef<HTMLDivElement>(null);
  const controls = useRef<Controls | null>(null);
  const ctrlRef = useRef(false);
  const [ctrl, setCtrlState] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState("");

  const setCtrl = useCallback((on: boolean) => {
    ctrlRef.current = on;
    setCtrlState(on);
  }, []);

  // Latest props, read from inside long-lived listeners.
  const cb = useRef(props);
  useEffect(() => {
    cb.current = props;
  });

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const base = `/api/projects/${encodeURIComponent(projectId)}/terminal/${encodeURIComponent(sessionId)}`;
    const abort = new AbortController();
    let disposed = false;
    let term: Terminal | null = null;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    let themeObserver: MutationObserver | undefined;
    let sizeObserver: ResizeObserver | undefined;
    let ended = false;

    // ----- input: ordered, one request at a time -----
    let pending = "";
    let sending = false;
    let inputBroken = false;

    const reportExpiry = (data: { expiresAt?: number; serverNow?: number }) => {
      if (typeof data.expiresAt === "number" && typeof data.serverNow === "number") {
        cb.current.onDeadline(Date.now() + (data.expiresAt - data.serverNow));
      }
    };

    const problem = (message: string) => {
      pending = "";
      inputBroken = true;
      cb.current.onInputProblem(message);
    };

    const flush = async () => {
      if (sending || ended || disposed) return;
      sending = true;
      try {
        while (pending.length > 0 && !ended && !disposed) {
          let n = Math.min(INPUT_CHUNK, pending.length);
          // Never cut a surrogate pair in half.
          const last = pending.charCodeAt(n - 1);
          if (n < pending.length && last >= 0xd800 && last <= 0xdbff) n -= 1;
          const data = pending.slice(0, n);
          pending = pending.slice(n);
          const res = await fetch(`${base}/input`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ data }),
            signal: abort.signal,
          });
          if (res.status === 404) {
            // The session is gone; the stream will say why.
            pending = "";
            break;
          }
          if (res.status === 429) {
            // Refused before it reached the shell (a long paste, say): wait, then send the same text.
            pending = data + pending;
            await sleep(clamp(Number(res.headers.get("retry-after")) || 1, 1, 60) * 1000);
            continue;
          }
          if (!res.ok) throw new Error(`input ${res.status}`);
          if (inputBroken) {
            inputBroken = false;
            cb.current.onInputProblem(null);
          }
          // A malformed expiry hint must not mark accepted input as undelivered.
          reportExpiry(await res.json().catch(() => ({})));
        }
      } catch {
        if (!disposed && !abort.signal.aborted) {
          problem("Your last keys were not delivered. Check your connection.");
        }
      } finally {
        sending = false;
      }
    };

    const send = (data: string) => {
      pending += data;
      void flush();
    };

    // ----- size -----
    let lastSent = "";
    const postSize = (cols: number, rows: number) =>
      fetch(`${base}/resize`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cols, rows }),
        signal: abort.signal,
      });
    const sendSize = async (cols: number, rows: number) => {
      const key = `${cols}x${rows}`;
      if (key === lastSent || ended) return;
      lastSent = key;
      try {
        await postSize(cols, rows);
      } catch {
        lastSent = "";
      }
    };
    // A full-screen program only repaints when the size changes, so change it and change it back.
    const redraw = async () => {
      if (!term || ended) return;
      const { cols, rows } = term;
      try {
        await postSize(cols, rows > MIN_ROWS ? rows - 1 : rows + 1);
        await postSize(cols, rows);
      } catch {
        lastSent = "";
      }
    };

    // ----- output stream -----
    /** Bytes of the session's output already on this screen. Null before the first stream. */
    let offset: number | null = null;
    /** Replayed history is being drawn: the terminal's own replies to old queries must not be typed. */
    let muted = false;
    let run = 0;
    let streaming = false;
    let attemptAbort: AbortController | null = null;

    const finish = (reason: ScreenEnd) => {
      ended = true;
      cb.current.onEnd(reason);
    };

    const runStream = async (mine: number) => {
      const stale = () => disposed || ended || mine !== run;
      let attempt = 0;
      cb.current.onStatus({ kind: offset === null ? "connecting" : "reconnecting" });
      while (!stale()) {
        const local = new AbortController();
        attemptAbort = local;
        let silent: ReturnType<typeof setTimeout> | undefined;
        const heard = () => {
          clearTimeout(silent);
          silent = setTimeout(() => local.abort(), SILENT_STREAM_MS);
        };
        try {
          heard();
          const res = await fetch(`${base}/stream${offset === null ? "" : `?since=${offset}`}`, {
            headers: { accept: "text/event-stream" },
            cache: "no-store",
            signal: local.signal,
          });
          if (stale()) break;
          if (res.status === 404) return finish("gone");
          if (res.status === 401 || res.status === 403) {
            const body = (await res.json().catch(() => ({}))) as { error?: unknown };
            const said = typeof body.error === "string" ? body.error : null;
            streaming = false;
            cb.current.onStatus({
              kind: "disconnected",
              message: res.status === 401 ? SIGNED_OUT : (said ?? "The server refused the connection."),
            });
            return;
          }
          if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);

          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          let replaying = false;
          let redrawAfter = false;
          for (;;) {
            const { value, done } = await reader.read();
            if (done || stale()) break;
            heard();
            buf += decoder.decode(value, { stream: true });
            let cut: number;
            while ((cut = buf.indexOf("\n\n")) >= 0) {
              const block = buf.slice(0, cut);
              buf = buf.slice(cut + 2);
              let name = "message";
              let data = "";
              for (const line of block.split("\n")) {
                if (line.startsWith("event:")) name = line.slice(6).trim();
                else if (line.startsWith("data:")) data += line.slice(5).trim();
              }
              if (name === "ready") {
                attempt = 0;
                const info = JSON.parse(data || "{}") as { from?: number; reset?: boolean; replay?: number };
                if (info.reset) {
                  const history = cb.current.resumed || offset !== null;
                  // What follows does not continue what is on screen, so start from a clean one.
                  term?.reset();
                  replaying = history && !!info.replay;
                  redrawAfter = history;
                }
                if (typeof info.from === "number") offset = info.from;
                cb.current.onStatus({ kind: "live" });
                if (redrawAfter && !replaying) void redraw();
              } else if (name === "out" && data) {
                const bytes = base64ToBytes(data);
                if (offset !== null) offset += bytes.length;
                if (replaying) {
                  replaying = false;
                  muted = true;
                  term?.write(bytes, () => {
                    muted = false;
                    void redraw();
                  });
                } else {
                  term?.write(bytes);
                }
              } else if (name === "end") {
                let reason: ScreenEnd = "error";
                try {
                  reason = (JSON.parse(data) as { reason: ScreenEnd }).reason;
                } catch {
                  // Keep the generic reason.
                }
                return finish(reason);
              }
            }
          }
        } catch {
          // Dropped, timed out or stopped: the checks below tell them apart.
        } finally {
          clearTimeout(silent);
        }
        if (stale()) break;
        // The stream dropped without an end event: try again a few times.
        cb.current.onStatus({ kind: navigator.onLine ? "reconnecting" : "offline" });
        const delay = RECONNECT_DELAYS_MS[attempt];
        if (delay === undefined) {
          streaming = false;
          cb.current.onStatus({
            kind: "disconnected",
            message: "Lost the connection to the terminal. The shell may still be running.",
          });
          return;
        }
        attempt += 1;
        await sleep(delay);
      }
    };

    const stream = (on: boolean) => {
      if (on === streaming || ended || disposed) return;
      streaming = on;
      run += 1;
      attemptAbort?.abort();
      muted = false;
      if (on) void runStream(run);
    };

    // Coming back online or to the tab: do not make the person press Reconnect.
    const wake = () => {
      if (document.visibilityState === "visible" && cb.current.active) controls.current?.stream(true);
    };
    // A stream over a lost network can sit silent for a long time: drop it now, so the state is honest.
    const lost = () => attemptAbort?.abort();
    window.addEventListener("online", wake);
    window.addEventListener("offline", lost);
    document.addEventListener("visibilitychange", wake);

    // ----- xterm -----
    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
      ]);
      if (disposed) return;

      const reduceMotion = motionReduced();
      const t = new Terminal({
        fontFamily: FONT_FAMILY,
        fontSize: cb.current.fontSize,
        lineHeight: 1.25,
        cursorBlink: !reduceMotion,
        scrollback: 5000,
        theme: readTheme(host),
        allowProposedApi: false,
      });
      term = t;
      const fit = new FitAddon();
      t.loadAddon(fit);
      t.open(host);

      let lastEscape = 0;
      const reportClipboardFailure = (action: "copy" | "paste") => {
        toast.error(`Could not ${action}`, "Allow clipboard access and try again.");
      };
      const copySelection = async () => {
        const text = t.getSelection();
        if (text) {
          await copyToClipboard(text, navigator.clipboard, () => reportClipboardFailure("copy"));
        }
      };
      const pasteSelection = async () => {
        try {
          await pasteFromClipboard(
            navigator.clipboard,
            (text) => t.paste(text),
            () => reportClipboardFailure("paste"),
          );
        } finally {
          t.focus();
        }
      };
      t.attachCustomKeyEventHandler((e) => {
        if (e.type !== "keydown") return true;
        const key = e.key.toLowerCase();
        // Escape, then Tab: hand the keyboard back to the page.
        if (e.key === "Escape") lastEscape = Date.now();
        if (e.key === "Tab" && !e.shiftKey && Date.now() - lastEscape < ESCAPE_TAB_WINDOW_MS) {
          e.preventDefault();
          lastEscape = 0;
          cb.current.onLeave();
          return false;
        }
        // Search: Ctrl+Shift+F or Cmd+F. Plain Ctrl+F belongs to the shell.
        if (key === "f" && ((e.ctrlKey && e.shiftKey) || e.metaKey)) {
          e.preventDefault();
          setSearching(true);
          return false;
        }
        // Copy: Ctrl+Shift+C or Ctrl+Insert. Plain Ctrl+C stays an interrupt.
        if ((e.ctrlKey && e.shiftKey && key === "c") || (e.ctrlKey && e.key === "Insert")) {
          void copySelection();
          e.preventDefault();
          return false;
        }
        // Paste: Ctrl+V or Ctrl+Shift+V. The browser's paste event delivers the text.
        if (e.ctrlKey && !e.altKey && key === "v") return false;
        return true;
      });

      t.onData((data) => {
        if (muted) return;
        if (ctrlRef.current && data.length === 1) {
          setCtrl(false);
          send(withCtrl(data));
        } else {
          send(data);
        }
      });

      const fitNow = () => {
        if (disposed) return;
        // A hidden screen has no size to fit; measuring one gives nonsense that would reflow its scrollback.
        if (!host.clientWidth || !host.clientHeight) return;
        const dims = fit.proposeDimensions();
        if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) return;
        const cols = clamp(dims.cols, MIN_COLS, MAX_COLS);
        const rows = clamp(dims.rows, MIN_ROWS, MAX_ROWS);
        if (cols !== t.cols || rows !== t.rows) t.resize(cols, rows);
      };
      t.onResize(({ cols, rows }) => void sendSize(cols, rows));

      // Refit when the box changes, once resizing pauses.
      sizeObserver = new ResizeObserver(() => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(fitNow, 150);
      });
      sizeObserver.observe(host);

      // Follow the page theme (mode and colour theme) without a reload.
      themeObserver = new MutationObserver(() => {
        t.options.theme = readTheme(host);
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class", "style", "data-theme", "data-theme-preset"],
      });

      /** Where the last search landed, so the next one steps from there. */
      let at: { query: string; index: number } | null = null;

      controls.current = {
        send,
        cursor: (key, ctrlKey) => send(cursorKey(key, t.modes.applicationCursorKeysMode, ctrlKey)),
        copy: () => {
          void copySelection();
          t.focus();
        },
        paste: () => {
          void pasteSelection();
        },
        focus: () => t.focus(),
        setFontSize: (size) => {
          if (t.options.fontSize === size) return;
          t.options.fontSize = size;
          fitNow();
        },
        stream: (on) => {
          if (on && !streaming) {
            // Another view may have resized the shell while this one was away.
            lastSent = "";
            fitNow();
            void sendSize(t.cols, t.rows);
          }
          stream(on);
        },
        find: (text, step) => {
          const matches = findMatches(t.buffer.active, t.cols, text);
          if (matches.length === 0) {
            at = null;
            t.clearSelection();
            return text ? "No matches" : "";
          }
          // A new search starts at the newest match.
          const index =
            at?.query === text ? (at.index + step + matches.length) % matches.length : matches.length - 1;
          at = { query: text, index };
          const match = matches[index];
          t.select(match.col, match.row, match.length);
          t.scrollToLine(Math.max(0, match.row - Math.floor(t.rows / 2)));
          return `${index + 1} of ${matches.length}`;
        },
      };

      fitNow();
      if (cb.current.active) {
        controls.current.stream(true);
        t.focus();
      }
    })();

    return () => {
      disposed = true;
      abort.abort();
      attemptAbort?.abort();
      clearTimeout(resizeTimer);
      window.removeEventListener("online", wake);
      window.removeEventListener("offline", lost);
      document.removeEventListener("visibilitychange", wake);
      sizeObserver?.disconnect();
      themeObserver?.disconnect();
      controls.current = null;
      term?.dispose();
      term = null;
    };
  }, [projectId, sessionId, setCtrl]);

  useEffect(() => {
    controls.current?.stream(active);
    if (active) controls.current?.focus();
  }, [active]);

  useEffect(() => {
    if (!retry) return;
    controls.current?.stream(false);
    controls.current?.stream(true);
  }, [retry]);

  useEffect(() => {
    controls.current?.setFontSize(fontSize);
  }, [fontSize]);

  const find = (text: string, step: -1 | 1) => setFound(controls.current?.find(text, step) ?? "");
  const closeSearch = () => {
    setSearching(false);
    setFound("");
    controls.current?.focus();
  };
  const press = (data: string) => controls.current?.send(ctrl ? withCtrl(data) : data);
  const arrow = (key: ArrowKey) => controls.current?.cursor(key, ctrl);
  const afterKey = (action: () => void) => () => {
    action();
    setCtrl(false);
  };
  const keep = (e: React.MouseEvent) => e.preventDefault(); // keeps the soft keyboard open
  const touchOnly = "hidden max-sm:inline-flex pointer-coarse:inline-flex";

  const touchKey = (label: string, action: () => void) => (
    <Button type="button" variant="outline" onMouseDown={keep} onClick={afterKey(action)} className={touchOnly}>
      {label}
    </Button>
  );
  const iconKey = (label: string, icon: React.ReactNode, action: () => void, className?: string) => (
    <Button
      type="button"
      variant="outline"
      size="icon"
      aria-label={label}
      title={label}
      onMouseDown={keep}
      onClick={action}
      className={className}
    >
      {icon}
    </Button>
  );

  return (
    <div className={cn(fullScreen && "flex min-h-0 flex-1 flex-col")}>
      {searching ? (
        <form
          role="search"
          className="mb-2 flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            find(query, -1);
          }}
        >
          <Input
            autoFocus
            aria-label="Search the terminal"
            placeholder="Search output"
            value={query}
            className="min-w-0 flex-1 sm:max-w-72"
            onChange={(e) => {
              setQuery(e.target.value);
              find(e.target.value, -1);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") closeSearch();
              else if (e.key === "Enter" && e.shiftKey) {
                e.preventDefault();
                find(query, 1);
              }
            }}
          />
          <span role="status" className="min-w-20 text-sm text-muted-foreground tabular-nums">
            {found}
          </span>
          {iconKey("Previous match", <ArrowUpIcon aria-hidden="true" />, () => find(query, -1))}
          {iconKey("Next match", <ArrowDownIcon aria-hidden="true" />, () => find(query, 1))}
          {iconKey("Close search", <XIcon aria-hidden="true" />, closeSearch)}
        </form>
      ) : null}
      <div
        ref={hostRef}
        role="group"
        aria-label={props.label}
        className={cn(
          "w-full overflow-hidden rounded-lg bg-background shadow-border-small focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-ring [&_.xterm]:p-2 [&_.xterm-viewport]:bg-transparent!",
          fullScreen ? "min-h-0 flex-1" : "h-[clamp(280px,62dvh,720px)]"
        )}
      />
      <div role="toolbar" aria-label="Terminal keys" className="mt-2 flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" onMouseDown={keep} onClick={() => controls.current?.copy()}>
          <CopyIcon aria-hidden="true" data-icon="inline-start" />
          Copy
        </Button>
        <Button type="button" variant="outline" onMouseDown={keep} onClick={() => controls.current?.paste()}>
          <ClipboardTextIcon aria-hidden="true" data-icon="inline-start" />
          Paste
        </Button>
        <Button type="button" variant="outline" onMouseDown={keep} onClick={() => controls.current?.send("\x03")}>
          Ctrl+C
        </Button>
        {touchKey("Esc", () => press("\x1b"))}
        {touchKey("Tab", () => press("\t"))}
        <Button
          type="button"
          variant={ctrl ? "default" : "outline"}
          aria-pressed={ctrl}
          onMouseDown={keep}
          onClick={() => setCtrl(!ctrl)}
          className={touchOnly}
        >
          Ctrl
        </Button>
        {iconKey("Arrow left", <ArrowLeftIcon aria-hidden="true" />, afterKey(() => arrow("left")), touchOnly)}
        {iconKey("Arrow up", <ArrowUpIcon aria-hidden="true" />, afterKey(() => arrow("up")), touchOnly)}
        {iconKey("Arrow down", <ArrowDownIcon aria-hidden="true" />, afterKey(() => arrow("down")), touchOnly)}
        {iconKey("Arrow right", <ArrowRightIcon aria-hidden="true" />, afterKey(() => arrow("right")), touchOnly)}
        {touchKey("Home", () => arrow("home"))}
        {touchKey("End", () => arrow("end"))}
        {touchKey("PgUp", () => controls.current?.send("\x1b[5~"))}
        {touchKey("PgDn", () => controls.current?.send("\x1b[6~"))}
        {touchKey("|", () => press("|"))}
        {touchKey("/", () => press("/"))}
        {touchKey("-", () => press("-"))}
        {touchKey("~", () => press("~"))}
        <div className="ml-auto flex items-center gap-2">
          {iconKey("Search (Ctrl+Shift+F)", <MagnifyingGlassIcon aria-hidden="true" />, () =>
            searching ? closeSearch() : setSearching(true)
          )}
          {iconKey("Smaller text", <MinusIcon aria-hidden="true" />, () =>
            props.onFontSize(Math.max(FONT_SIZE.min, fontSize - 1))
          )}
          <span className="text-sm text-muted-foreground tabular-nums" aria-label={`Text size ${fontSize}`}>
            {fontSize}
          </span>
          {iconKey("Larger text", <PlusIcon aria-hidden="true" />, () =>
            props.onFontSize(Math.min(FONT_SIZE.max, fontSize + 1))
          )}
          {iconKey(
            fullScreen ? "Exit full screen" : "Full screen",
            fullScreen ? <ArrowsInIcon aria-hidden="true" /> : <ArrowsOutIcon aria-hidden="true" />,
            () => props.onFullScreen(!fullScreen)
          )}
        </div>
      </div>
    </div>
  );
}
