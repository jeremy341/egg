import { randomBytes } from "node:crypto";
import { audit } from "@/server/audit";
import { projectDir } from "@/server/deploy/layout";
import { HttpError, notFound } from "@/server/http";
import { getProjectForUser } from "@/server/projects";
import { connectToServer, getServerForUser } from "@/server/servers";
import { SshError } from "@/server/ssh/connection";
import { probeSession } from "@/server/ssh/probe";
import type { ShellHandle } from "@/server/ssh/shell";
import { serverAddress } from "@/lib/site";

/** Browser terminal sessions run a root shell, so every call checks ownership and enforces idle and total
 * limits. Keystrokes and output are never logged. */

export const TERMINAL_LIMITS = {
  /** No input for this long ends the session. */
  idleMs: 10 * 60_000,
  /** A session never lives longer than this, active or not. */
  maxAgeMs: 60 * 60_000,
  /** Output kept per session so a page reload can pick up where it left off. */
  bufferBytes: 64 * 1024,
  /** One input request carries at most this many bytes. */
  inputBytes: 8 * 1024,
  minCols: 20,
  maxCols: 400,
  minRows: 5,
  maxRows: 200,
  /** Sessions open at once on the whole server. */
  maxSessions: 50,
  /** Sessions one user may hold at once, across all projects, so one account cannot use the server's share. */
  maxSessionsPerUser: 5,
  /** Tabs one user may hold for one project in the browser. An access token still gets one. */
  maxSessionsPerProject: 3,
  /** How long a closed session's reason is kept, so a stream that reconnects can still be told why. */
  closedMemoryMs: 2 * 60_000,
} as const;

export type CloseReason =
  | "closed" // the user pressed Close
  | "idle" // no input for idleMs
  | "limit" // maxAgeMs reached
  | "shell-exit" // the shell ended (the user typed exit)
  | "connection-lost" // the SSH connection dropped
  | "signed-out" // the account signed out, a session was revoked, or the account was deleted
  | "disabled" // the owner turned the terminal off for this server
  | "error";

export type TerminalSize = { cols: number; rows: number };

export type SessionInfo = {
  sessionId: string;
  banner: string;
  /** "root", "uid 1000", or null when it could not be read. */
  identity: string | null;
  host: string;
  openedAt: number;
  /** When the session ends if nothing more happens: the earlier of the idle and total limits. */
  expiresAt: number;
  idleMs: number;
  maxAgeMs: number;
  serverNow: number;
};

export type Subscriber = {
  onData: (chunk: Buffer) => void;
  onEnd: (reason: CloseReason) => void;
};

export type Subscription =
  | { ended: CloseReason }
  | {
      replay: Buffer;
      /** Offset (bytes since the session opened) of the first replayed byte. */
      from: number;
      /** True when the replay does not continue from the caller's offset, so its screen must be cleared. */
      reset: boolean;
      unsubscribe: () => void;
    };

export type ConnectedShell = {
  shell: ShellHandle;
  /** uid of the shell's user, from the probe. */
  uid: number | null;
  host: string;
};

export type TerminalDeps = {
  now: () => number;
  newId: () => string;
  /** Must throw a 404 HttpError for a project the user does not own. */
  getProject: (userId: string, projectId: string) => Promise<{ id: string; serverId: string; slug: string }>;
  connect: (
    userId: string,
    project: { id: string; serverId: string; slug: string },
    size: TerminalSize
  ) => Promise<ConnectedShell>;
  audit: (
    userId: string | null,
    action: string,
    target?: string | null,
    meta?: Record<string, string | number | boolean | null>
  ) => Promise<void>;
};

/** Who an API access token is, when it (and not the browser) opened or closed a session. */
export type TerminalActor = { tokenId?: string | null };

/** Audit meta for an action done through an access token; nothing for the browser. */
function actorMeta(tokenId: string | null | undefined): Record<string, string> {
  return tokenId ? { via: "api", token: tokenId } : {};
}

/** What a poll for new output returns. Offsets count bytes since the session opened. */
export type TerminalRead = {
  /** New output as UTF-8. Never ends in the middle of a character. */
  data: Buffer;
  /** Pass this as `since` next time. */
  offset: number;
  /** The oldest offset still held. If the caller's `since` was older, output was missed. */
  start: number;
  /** True when `since` was older than `start`: the buffer only keeps the last 64 KB. */
  missed: boolean;
  /** Set once the session has ended (kept for a short while after). */
  ended: CloseReason | null;
  /** When the session ends if nothing more happens. Null once it has ended. */
  expiresAt: number | null;
};

type Session = {
  id: string;
  userId: string;
  projectId: string;
  serverId: string;
  shell: ShellHandle;
  banner: string;
  identity: string | null;
  host: string;
  openedAt: number;
  lastInputAt: number;
  chunks: Buffer[];
  bufferedBytes: number;
  /** Every byte ever received, so a reader can ask for "everything since offset N". */
  received: number;
  /** The API token that opened the session, if one did. Recorded in the audit log. */
  tokenId: string | null;
  /** The API token that closed it, if one did. */
  closedByToken: string | null;
  subscribers: Set<Subscriber>;
  timer: NodeJS.Timeout | null;
  closed: boolean;
};

const SESSION_ID = /^[A-Za-z0-9_-]{22}$/;

/** Length of the longest prefix of `b` that does not end in the middle of a UTF-8 character. */
export function completeUtf8(b: Buffer): number {
  let i = b.length - 1;
  let back = 0;
  while (i >= 0 && back < 3 && (b[i] & 0xc0) === 0x80) {
    i--;
    back++;
  }
  if (i < 0) return b.length;
  const lead = b[i];
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return b.length - i >= need ? b.length : i;
}

/** True for a session id this module could have made. Anything else is a 404 without a lookup. */
export function isSessionId(value: string): boolean {
  return SESSION_ID.test(value);
}

export function describeIdentity(uid: number | null, host: string): { identity: string | null; banner: string } {
  if (uid === 0) {
    return { identity: "root", banner: `This shell runs as root on ${host}.` };
  }
  if (uid !== null && Number.isInteger(uid) && uid > 0) {
    return {
      identity: `uid ${uid}`,
      banner: `This shell runs as the container user (uid ${uid}) on ${host}.`,
    };
  }
  return {
    identity: null,
    banner: `This shell runs as the user Nest gives this container, on ${host}.`,
  };
}

/** Whole numbers inside the limits, or a 400. */
export function checkSize(size: TerminalSize): TerminalSize {
  const { cols, rows } = size;
  const L = TERMINAL_LIMITS;
  if (
    !Number.isInteger(cols) ||
    !Number.isInteger(rows) ||
    cols < L.minCols ||
    cols > L.maxCols ||
    rows < L.minRows ||
    rows > L.maxRows
  ) {
    throw new HttpError(
      400,
      `The terminal size must be ${L.minCols} to ${L.maxCols} columns and ${L.minRows} to ${L.maxRows} rows.`,
      "validation"
    );
  }
  return { cols, rows };
}

const sessionNotFound = () => notFound("Terminal session not found");

/** The most simultaneous live views of one session: real dashboards use a handful. */
const MAX_SUBSCRIBERS = 16;

export class TerminalManager {
  private readonly deps: TerminalDeps;
  private readonly sessions = new Map<string, Session>();
  /**
   * Keys whose session is still being opened (connecting), so a second click cannot start another.
   * `cancelled` is set when the user signs out or the terminal is switched off mid-connect.
   */
  private readonly opening = new Map<
    string,
    { userId: string; serverId: string; tokenId: string | null; cancelled: CloseReason | null }
  >();
  private readonly closedMemory = new Map<string, { userId: string; projectId: string; reason: CloseReason; until: number }>();

  constructor(deps: Partial<TerminalDeps> = {}) {
    this.deps = {
      now: () => Date.now(),
      newId: () => randomBytes(16).toString("base64url"),
      getProject: getProjectForUser,
      connect: connectToContainer,
      audit,
      ...deps,
    };
  }

  /** Open a shell for the project's owner. Fails with 404 for anyone else and 409 past the per-project limit. */
  async open(
    userId: string,
    projectId: string,
    size: TerminalSize,
    actor: TerminalActor = {}
  ): Promise<SessionInfo> {
    const checked = checkSize(size);
    // Ownership first: the same 404 whether the project is missing or someone else's.
    const project = await this.deps.getProject(userId, projectId);

    const key = `${userId}:${project.id}`;
    // One connect at a time per project, so a double click cannot start two.
    const held = this.ofProject(userId, project.id).length;
    const perProject = actor.tokenId ? 1 : TERMINAL_LIMITS.maxSessionsPerProject;
    if (this.opening.has(key) || held >= perProject) {
      throw new HttpError(
        409,
        held > 1
          ? `This project already has ${held} terminals open. Close one first.`
          : "A terminal is already open for this project. Resume or close it first.",
        "conflict"
      );
    }
    if (this.sessions.size + this.opening.size >= TERMINAL_LIMITS.maxSessions) {
      throw new HttpError(503, "Too many terminals are open right now. Try again soon.", "busy");
    }

    let mine = 0;
    for (const s of this.sessions.values()) if (s.userId === userId) mine++;
    for (const o of this.opening.values()) if (o.userId === userId) mine++;
    if (mine >= TERMINAL_LIMITS.maxSessionsPerUser) {
      throw new HttpError(
        429,
        `You can have ${TERMINAL_LIMITS.maxSessionsPerUser} terminals open at once. Close one first.`,
        "too_many"
      );
    }

    const pending = {
      userId,
      serverId: project.serverId,
      tokenId: actor.tokenId ?? null,
      cancelled: null as CloseReason | null,
    };
    this.opening.set(key, pending);
    try {
      const { shell, uid, host } = await this.deps.connect(userId, project, checked);
      if (pending.cancelled) {
        // Signed out or switched off while connecting: the shell must not outlive that.
        try {
          shell.close();
        } catch {
          // Already gone.
        }
        throw new HttpError(403, "The terminal was closed before it opened.", "closed");
      }
      const { identity, banner } = describeIdentity(uid, host);
      const now = this.deps.now();
      const session: Session = {
        id: this.deps.newId(),
        userId,
        projectId: project.id,
        serverId: project.serverId,
        shell,
        banner,
        identity,
        host,
        openedAt: now,
        lastInputAt: now,
        chunks: [],
        bufferedBytes: 0,
        received: 0,
        tokenId: actor.tokenId ?? null,
        closedByToken: null,
        subscribers: new Set(),
        timer: null,
        closed: false,
      };
      this.sessions.set(session.id, session);

      // Logged before the shell can report a close, so the log reads open, then close.
      void this.deps.audit(userId, "terminal.open", project.id, {
        project: project.id,
        ...actorMeta(actor.tokenId),
      });

      shell.onData((chunk) => this.receive(session, chunk));
      shell.onClose((reason) =>
        void this.end(
          session,
          reason === "exit" ? "shell-exit" : reason === "connection-lost" ? "connection-lost" : "error"
        )
      );
      this.schedule(session);
      return this.describe(session);
    } finally {
      this.opening.delete(key);
    }
  }

  /** The oldest open session for this user and project, if any. */
  active(userId: string, projectId: string): SessionInfo | null {
    return this.list(userId, projectId)[0] ?? null;
  }

  /** This user's open sessions for one project, oldest first. */
  list(userId: string, projectId: string): SessionInfo[] {
    return this.ofProject(userId, projectId).map((s) => this.describe(s));
  }

  /** Session details for its owner. 404 for anyone else. */
  info(userId: string, projectId: string, sessionId: string): SessionInfo {
    return this.describe(this.owned(userId, projectId, sessionId));
  }

  /** Send keystrokes. Counts as activity, so it moves the idle deadline. */
  write(userId: string, projectId: string, sessionId: string, data: string): SessionInfo {
    const session = this.owned(userId, projectId, sessionId);
    if (typeof data !== "string" || data.length === 0) {
      throw new HttpError(400, "Nothing to send.", "validation");
    }
    if (Buffer.byteLength(data, "utf8") > TERMINAL_LIMITS.inputBytes) {
      throw new HttpError(
        413,
        `Send at most ${TERMINAL_LIMITS.inputBytes} bytes at a time.`,
        "too_large"
      );
    }
    session.lastInputAt = this.deps.now();
    this.schedule(session);
    session.shell.write(data);
    return this.describe(session);
  }

  /** Change the terminal size. Not activity: reflowing the window must not keep a session alive. */
  resize(userId: string, projectId: string, sessionId: string, size: TerminalSize): void {
    const session = this.owned(userId, projectId, sessionId);
    const { cols, rows } = checkSize(size);
    session.shell.resize(cols, rows);
  }

  /** Close the session now. */
  close(userId: string, projectId: string, sessionId: string, actor: TerminalActor = {}): void {
    const session = this.owned(userId, projectId, sessionId);
    session.closedByToken = actor.tokenId ?? null;
    void this.end(session, "closed");
  }

  /** Read from a byte offset without extending the idle deadline; report when the 64 KB buffer was overrun. */
  read(userId: string, projectId: string, sessionId: string, since: number): TerminalRead {
    this.forgetOld();
    const gone = this.closedMemory.get(sessionId);
    if (gone && gone.userId === userId && gone.projectId === projectId && !this.sessions.has(sessionId)) {
      return { data: Buffer.alloc(0), offset: since, start: since, missed: false, ended: gone.reason, expiresAt: null };
    }
    const s = this.owned(userId, projectId, sessionId);
    const end = s.received;
    const start = end - s.bufferedBytes;
    const missed = since < start;
    let from = Math.min(Math.max(since, start), end);
    let bytes = Buffer.concat(s.chunks).subarray(from - start);
    if (from === start && start > 0) {
      // The buffer was cut at an arbitrary byte: skip the tail of a character that began before it.
      let skip = 0;
      while (skip < 3 && skip < bytes.length && (bytes[skip] & 0xc0) === 0x80) skip++;
      bytes = bytes.subarray(skip);
      from += skip;
    }
    const whole = completeUtf8(bytes);
    bytes = bytes.subarray(0, whole);
    return { data: bytes, offset: from + whole, start, missed, ended: null, expiresAt: this.deadline(s) };
  }

  /**
   * Stream from the buffered tail so reloads resume, or from `since` so a viewer that still holds its screen
   * gets only what it missed. Recently closed sessions return their close reason.
   */
  subscribe(userId: string, projectId: string, sessionId: string, sub: Subscriber, since?: number): Subscription {
    this.forgetOld();
    const gone = this.closedMemory.get(sessionId);
    if (gone && gone.userId === userId && gone.projectId === projectId && !this.sessions.has(sessionId)) {
      return { ended: gone.reason };
    }
    const session = this.owned(userId, projectId, sessionId);
    // Every subscriber is a buffered view of the session's output. Without a
    // cap, scripted streams against one session amplify memory on the instance.
    if (session.subscribers.size >= MAX_SUBSCRIBERS) {
      throw new HttpError(429, "This terminal has too many live views open. Close one and try again.", "busy");
    }
    session.subscribers.add(sub);
    const buffered = Buffer.concat(session.chunks);
    const start = session.received - session.bufferedBytes;
    const resumes = since !== undefined && since >= start && since <= session.received;
    let skip = resumes ? since - start : 0;
    if (!resumes && start > 0) {
      // The buffer was cut at an arbitrary byte: skip the tail of a character that began before it.
      while (skip < 3 && skip < buffered.length && (buffered[skip] & 0xc0) === 0x80) skip++;
    }
    return {
      replay: buffered.subarray(skip),
      from: start + skip,
      reset: !resumes,
      unsubscribe: () => {
        session.subscribers.delete(sub);
      },
    };
  }

  /** Close matching sessions, including in-progress connections; resolve after each close is audited. */
  async closeAllForUser(userId: string, reason: CloseReason, opts: { serverId?: string } = {}): Promise<number> {
    const logs: Promise<void>[] = [];
    for (const s of [...this.sessions.values()]) {
      if (s.userId !== userId) continue;
      if (opts.serverId !== undefined && s.serverId !== opts.serverId) continue;
      logs.push(this.end(s, reason));
    }
    for (const p of this.opening.values()) {
      if (p.userId !== userId) continue;
      if (opts.serverId !== undefined && p.serverId !== opts.serverId) continue;
      p.cancelled = reason;
    }
    await Promise.all(logs);
    return logs.length;
  }

  /** Close the terminals one API token opened, and cancel any of its still connecting. Used when the token is revoked. */
  async closeAllForToken(userId: string, tokenId: string, reason: CloseReason): Promise<number> {
    const logs: Promise<void>[] = [];
    for (const s of [...this.sessions.values()]) {
      if (s.userId === userId && s.tokenId === tokenId) logs.push(this.end(s, reason));
    }
    for (const p of this.opening.values()) {
      if (p.userId === userId && p.tokenId === tokenId) p.cancelled = reason;
    }
    await Promise.all(logs);
    return logs.length;
  }

  /** Number of open sessions. For tests and diagnostics. */
  get size(): number {
    return this.sessions.size;
  }

  /** Close everything. For process shutdown and tests. */
  closeAll(): void {
    for (const s of [...this.sessions.values()]) void this.end(s, "closed");
  }

  // ---------------------------------------------------------------------

  private ofProject(userId: string, projectId: string): Session[] {
    return [...this.sessions.values()].filter((s) => s.userId === userId && s.projectId === projectId);
  }

  /** The session if it exists and belongs to this user and project. The same 404 for every other case. */
  private owned(userId: string, projectId: string, sessionId: string): Session {
    const session = this.sessions.get(sessionId);
    if (!session || session.userId !== userId || session.projectId !== projectId || session.closed) {
      throw sessionNotFound();
    }
    return session;
  }

  private describe(s: Session): SessionInfo {
    return {
      sessionId: s.id,
      banner: s.banner,
      identity: s.identity,
      host: s.host,
      openedAt: s.openedAt,
      expiresAt: this.deadline(s),
      idleMs: TERMINAL_LIMITS.idleMs,
      maxAgeMs: TERMINAL_LIMITS.maxAgeMs,
      serverNow: this.deps.now(),
    };
  }

  private deadline(s: Session): number {
    return Math.min(s.openedAt + TERMINAL_LIMITS.maxAgeMs, s.lastInputAt + TERMINAL_LIMITS.idleMs);
  }

  private receive(s: Session, chunk: Buffer) {
    if (s.closed) return;
    s.received += chunk.length;
    // Keep only the newest bufferBytes. A chunk bigger than the cap is cut to its tail.
    const cap = TERMINAL_LIMITS.bufferBytes;
    const piece = chunk.length > cap ? chunk.subarray(chunk.length - cap) : chunk;
    s.chunks.push(piece);
    s.bufferedBytes += piece.length;
    while (s.bufferedBytes > cap && s.chunks.length > 0) {
      const over = s.bufferedBytes - cap;
      const first = s.chunks[0];
      if (first.length <= over) {
        s.chunks.shift();
        s.bufferedBytes -= first.length;
      } else {
        s.chunks[0] = first.subarray(over);
        s.bufferedBytes -= over;
      }
    }
    for (const sub of [...s.subscribers]) {
      try {
        // The whole chunk, so a viewer's byte count stays in step with `received`.
        sub.onData(chunk);
      } catch {
        s.subscribers.delete(sub);
      }
    }
  }

  /** (Re)arm the single timer that fires at the nearer of the two deadlines. */
  private schedule(s: Session) {
    if (s.closed) return;
    if (s.timer) clearTimeout(s.timer);
    const delay = Math.max(0, this.deadline(s) - this.deps.now());
    s.timer = setTimeout(() => this.checkSessionDeadline(s), delay);
    s.timer.unref?.();
  }

  private checkSessionDeadline(s: Session) {
    if (s.closed) return;
    const now = this.deps.now();
    if (now >= s.openedAt + TERMINAL_LIMITS.maxAgeMs) void this.end(s, "limit");
    else if (now >= s.lastInputAt + TERMINAL_LIMITS.idleMs) void this.end(s, "idle");
    else this.schedule(s);
  }

  /** The one place a session ends. Safe to call twice. Resolves when the close is in the audit log. */
  private end(s: Session, reason: CloseReason): Promise<void> {
    if (s.closed) return Promise.resolve();
    s.closed = true;
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    this.sessions.delete(s.id);
    this.forgetOld();
    this.closedMemory.set(s.id, {
      userId: s.userId,
      projectId: s.projectId,
      reason,
      until: this.deps.now() + TERMINAL_LIMITS.closedMemoryMs,
    });

    try {
      s.shell.close();
    } catch {
      // The shell is already gone.
    }
    for (const sub of [...s.subscribers]) {
      try {
        sub.onEnd(reason);
      } catch {
        // A broken stream must not stop the others.
      }
    }
    s.subscribers.clear();
    s.chunks = [];
    s.bufferedBytes = 0;

    // A close from the browser carries no token. Anything else (idle, limit, the shell
    // exiting) belongs to the session, so it keeps the token that opened it.
    const byToken = reason === "closed" ? s.closedByToken : s.tokenId;
    return this.deps.audit(s.userId, "terminal.close", s.projectId, {
      project: s.projectId,
      reason,
      seconds: Math.round((this.deps.now() - s.openedAt) / 1000),
      ...actorMeta(byToken),
    });
  }

  private forgetOld() {
    const now = this.deps.now();
    for (const [id, g] of this.closedMemory) {
      if (g.until <= now) this.closedMemory.delete(id);
    }
  }
}

// ---------------------------------------------------------------------------
// Real container connection

function toHttp(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  if (err instanceof SshError) {
    return new HttpError(502, `Could not open a terminal: ${err.message}`, "upstream");
  }
  return new HttpError(502, "Could not open a terminal on your container.", "upstream");
}

async function connectToContainer(
  userId: string,
  project: { id: string; serverId: string; slug: string },
  size: TerminalSize
): Promise<ConnectedShell> {
  const server = await getServerForUser(userId, project.serverId);
  // A root shell must only ever reach the machine whose key we recorded.
  if (!server.hostKeyFingerprint) {
    throw new HttpError(
      409,
      "This server has not been verified yet. Run Test connection on the Connect page first.",
      "conflict"
    );
  }
  const host = serverAddress(server);

  let session;
  try {
    session = await connectToServer(server);
  } catch (err) {
    throw toHttp(err);
  }
  try {
    const probe = await probeSession(session);
    const shell = await session.openShell({
      cols: size.cols,
      rows: size.rows,
      cwd: projectDir(probe.home, project.slug),
    });
    const ssh = session;
    // This connection exists only for this terminal: closing either closes both.
    const wrapped: ShellHandle = {
      write: (d) => shell.write(d),
      resize: (c, r) => shell.resize(c, r),
      onData: (cb) => shell.onData(cb),
      onClose: (cb) =>
        shell.onClose((reason) => {
          ssh.close();
          cb(reason);
        }),
      close: () => {
        shell.close();
        ssh.close();
      },
    };
    return { shell: wrapped, uid: probe.uid, host };
  } catch (err) {
    session.close();
    throw toHttp(err);
  }
}

// ---------------------------------------------------------------------------
// The shared instance

const KEY = Symbol.for("egg.terminal-manager");

/**
 * One manager per process. It is kept on globalThis so route modules that are
 * bundled separately (and dev-server reloads) all see the same sessions.
 */
export function terminals(): TerminalManager {
  const g = globalThis as unknown as Record<symbol, TerminalManager | undefined>;
  return (g[KEY] ??= new TerminalManager());
}
