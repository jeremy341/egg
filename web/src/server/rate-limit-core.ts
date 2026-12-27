/** Import-free in-process limits shared by proxy and route helpers; the map is bounded and resets on restart. */

export type RateResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

type Entry = {
  /** Timestamps of counted requests, oldest first. */
  stamps: number[];
  /** The window the stamps were counted in, so a sweep can tell when the entry has expired. */
  windowMs: number;
  /** Epoch ms until which the key is banned. 0 when not banned. */
  bannedUntil: number;
};

const SWEEP_EVERY_MS = 60_000;

export class SlidingWindowLimiter {
  private readonly entries = new Map<string, Entry>();
  private lastSweep: number;

  constructor(
    private readonly maxKeys = 10_000,
    private readonly now: () => number = () => Date.now()
  ) {
    this.lastSweep = now();
  }

  /** Record one request for `key` if it fits in `limit` per `windowMs`. */
  check(key: string, limit: number, windowMs: number): RateResult {
    const now = this.now();
    const cutoff = now - windowMs;
    const old = this.entries.get(key);
    const stamps = old?.stamps.filter((t) => t > cutoff) ?? [];
    const bannedUntil = old?.bannedUntil ?? 0;

    if (stamps.length >= limit) {
      // Refresh so the oldest-inserted eviction order follows recent use.
      this.put(key, { stamps, windowMs, bannedUntil });
      const wait = stamps[0] + windowMs - now;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(wait / 1000)) };
    }

    stamps.push(now);
    this.put(key, { stamps, windowMs, bannedUntil });
    return { allowed: true };
  }

  /** Unlike `check()`, this always records the event. */
  countEvent(key: string, windowMs: number, keep: number): number {
    const now = this.now();
    const cutoff = now - windowMs;
    const old = this.entries.get(key);
    const stamps = old?.stamps.filter((t) => t > cutoff) ?? [];
    stamps.push(now);
    if (stamps.length > keep) stamps.splice(0, stamps.length - keep);
    this.put(key, { stamps, windowMs, bannedUntil: old?.bannedUntil ?? 0 });
    return stamps.length;
  }

  /** Ban `key` for `durationMs` from now. Requests for it are refused until then. */
  ban(key: string, durationMs: number): void {
    const now = this.now();
    const old = this.entries.get(key);
    this.put(key, { stamps: old?.stamps ?? [], windowMs: old?.windowMs ?? 0, bannedUntil: now + durationMs });
  }

  /** Milliseconds left on a ban, or 0 when `key` is not banned. */
  banRemainingMs(key: string): number {
    const until = this.entries.get(key)?.bannedUntil ?? 0;
    return Math.max(0, until - this.now());
  }

  /** How many keys are banned right now. */
  activeBans(): number {
    const now = this.now();
    let n = 0;
    for (const e of this.entries.values()) if (e.bannedUntil > now) n++;
    return n;
  }

  /** True when `key` has used up `limit` in the window. Records nothing. */
  isFull(key: string, limit: number, windowMs: number): boolean {
    const cutoff = this.now() - windowMs;
    return (this.entries.get(key)?.stamps.filter((t) => t > cutoff).length ?? 0) >= limit;
  }

  /** Drop every key whose window and ban have ended. */
  sweep(): void {
    const now = this.now();
    for (const [k, e] of this.entries) {
      if (!this.live(e, now)) this.entries.delete(k);
    }
    this.lastSweep = now;
  }

  /** sweep(), but at most once a minute, so it can be called on every request. */
  sweepIfDue(): void {
    if (this.now() - this.lastSweep >= SWEEP_EVERY_MS) this.sweep();
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  private live(e: Entry, now: number): boolean {
    if (e.bannedUntil > now) return true;
    const last = e.stamps[e.stamps.length - 1];
    return last !== undefined && last > now - e.windowMs;
  }

  /** Store an entry at the newest position, making room first when the table is full. */
  private put(key: string, entry: Entry): void {
    // Delete first so an existing key does not count against the cap, then refresh its order.
    this.entries.delete(key);
    if (this.entries.size >= this.maxKeys) this.makeRoom();
    this.entries.set(key, entry);
  }

  private makeRoom(): void {
    this.sweep();
    while (this.entries.size >= this.maxKeys) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
}

/** Shared request and account limit definitions. */
export const RATE_LIMITS = {
  terminalInput: { limit: 300, windowMs: 60_000, what: "terminal input" },
  // Any request that opens an SSH session to the user's container (inventory, usage, server tests, status probes,
  // logs, restarts, jobs, notification tests). Per signed-in user, per minute.
  sshSession: { limit: 10, windowMs: 60_000, what: "container sessions" },
  fileWrite: { limit: 60, windowMs: 60_000, what: "file changes" },
  orphanRemoval: { limit: 10, windowMs: 60_000, what: "leftover removals" },
  buildCacheClear: { limit: 5, windowMs: 60_000, what: "build cache clears" },
  // Shared bucket for slow container reads; service restarts have a tighter cap.
  sshCall: { limit: 10, windowMs: 60_000, what: "slow calls to your container" },
  // A bulk deployment action opens one fresh SSH session per id (up to MAX_BULK=50). Charge this bucket once per
  // id so a single request, or a burst of them, cannot open dozens of sessions inside a minute.
  bulkSsh: { limit: 20, windowMs: 60_000, what: "bulk deployment operations" },
  serviceRestart: { limit: 6, windowMs: 60_000, what: "service restarts" },
  // Resolving, reopening, ignoring or assigning error groups: database writes only, per signed-in user, per minute.
  errorTriage: { limit: 60, windowMs: 60_000, what: "error group changes" },
  signIn: { limit: 20, windowMs: 60_000, what: "sign-in attempts" },
  // Distributed password guesses still need a shared account ceiling when requests come from many addresses.
  // Public OAuth registration when the caller's address is unknown, so everyone shares one ceiling. It stays well
  // under what would fill the client table within the grace period that protects new registrations.
  clientRegistration: { limit: 10, windowMs: 60_000, what: "app registrations" },
  passwordEmailSlow: { limit: 60, windowMs: 60 * 60_000, what: "password sign-in for this account" },
  // Proving an email address: codes sent (per account and per address) and codes entered (per account).
  emailVerifySend: { limit: 5, windowMs: 60 * 60_000, what: "verification emails" },
  emailVerifyGuess: { limit: 20, windowMs: 60 * 60_000, what: "verification codes" },
  badToken: { limit: 60, windowMs: 60_000, what: "unrecognised access tokens" },
  // Every request one personal access token makes to the public API and MCP, whatever its bucket. Per token, on top
  // of the per-user buckets in api-v1-kit.ts.
  apiToken: { limit: 600, windowMs: 60_000, what: "requests with this access token" },
  // GitHub builds: per project, per hour. Keyed by project id (the project the build credential belongs to).
  buildUpload: { limit: 20, windowMs: 60 * 60_000, what: "build uploads" },
  buildEnv: { limit: 30, windowMs: 60 * 60_000, what: "build variable reads" },
  // "Test connection" in settings: it makes GitHub requests, so it is per signed-in user, per minute.
  githubCheck: { limit: 10, windowMs: 60_000, what: "GitHub connection tests" },
  // Replacing a project's Git connection asks the provider about the repository first: per signed-in user, per minute.
  connectionReplace: { limit: 10, windowMs: 60_000, what: "connection changes" },
  // Repository detection in the new-project flow is triggered on every keystroke and reads the tree and files of a
  // repo through the shared unauthenticated GitHub API (60 requests/hour/IP), so cap it tightly per signed-in user.
  repoDetect: { limit: 10, windowMs: 60_000, what: "repository detection requests" },
  // Sending a test notification posts to an external webhook, so keep it rare: per signed-in user, per minute.
  notifyTest: { limit: 5, windowMs: 60_000, what: "notification tests" },
  // Opening the pull request that adds the build workflow makes GitHub write calls, so it is per signed-in user.
  workflowPublish: { limit: 6, windowMs: 60_000, what: "workflow pull requests" },
  // Granting or removing an administrator, per signed-in administrator. Rare by design, so a low ceiling.
  adminGrant: { limit: 10, windowMs: 60_000, what: "administrator changes" },
  // The public homepage feed, per client address. It is cached for a minute, so this only stops a flood.
  publicFeed: { limit: 60, windowMs: 60_000, what: "the public deployments feed" },
  // Every request the proxy sees (pages and API), per client address.
  ingress: { limit: 600, windowMs: 60_000, what: "requests" },
  // The public JSON data routes (/api/stats, /api/public/*, /api/status/*), per client address, on top of `ingress`.
  ingressJson: { limit: 60, windowMs: 60_000, what: "public data requests" },
  // Prometheus scrapes are frequent but predictable; allow 120 per minute per client address.
  ingressMetrics: { limit: 120, windowMs: 60_000, what: "metrics scrapes" },
  // The GitHub webhook, per client address. Checked only after the webhook's own cheap refusals. GitHub sends bursts
  // from a few addresses, so this is set well above a normal delivery rate.
  ingressWebhook: { limit: 600, windowMs: 60_000, what: "webhook deliveries" },
  // Requests whose address is unknown (TRUST_PROXY off), which all share one key. Only a high safety ceiling, because
  // one shared key cannot be banned per client without locking every user out.
  ingressGlobal: { limit: 6_000, windowMs: 60_000, what: "requests" },
  // Bounds forged cookie claims without sharing the anonymous bucket with signed-in browsers.
  ingressSessionGlobal: { limit: 6_000, windowMs: 60_000, what: "requests with a session cookie" },
} as const;

export type RateBucket = keyof typeof RATE_LIMITS;

/** Refusal threshold and duration for address bans, applied before route work. */
export const INGRESS_BAN = {
  refusals: 300,
  windowMs: 5 * 60_000,
  banMs: 15 * 60_000,
} as const;

const KEY = Symbol.for("egg.rate-limiter");

/** Shared by proxy and route bundles; auth and admin routes add a persistent check after this in-process gate. */
export function rateLimiter(): SlidingWindowLimiter {
  const global = globalThis as typeof globalThis & Record<symbol, SlidingWindowLimiter | undefined>;
  return (global[KEY] ??= new SlidingWindowLimiter());
}

/** Use the rightmost forwarded address only behind a trusted proxy; otherwise ignore headers and use the socket address. */
export function pickClientIp(
  headers: Headers,
  trustProxy: boolean,
  socketAddress?: string | null
): string | null {
  if (!trustProxy) return socketAddress?.trim() || null;
  const last = headers.get("x-forwarded-for")?.split(",").pop()?.trim();
  return last || headers.get("x-real-ip")?.trim() || null;
}

export type IngressBucket = "all" | "json" | "metrics" | "webhook";

export type Admission =
  | { refused: false }
  | { refused: true; banned: boolean; retryAfterSeconds: number };

/** Without a trusted address, a token-shaped session cookie gets a per-session bucket; it remains an unverified claim. */
function sessionCookieKey(headers: Headers): string | null {
  const cookie = headers.get("cookie");
  if (!cookie) return null;
  for (const part of cookie.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0 || !["egg_session", "__Host-egg_session"].includes(part.slice(0, eq).trim())) continue;
    const token = part.slice(eq + 1).trim();
    if (token && /^(h\.)?[A-Za-z0-9_-]+$/.test(token)) return `session:${token}`;
  }
  return null;
}

/** Unknown-address users, cookie claims, and anonymous requests use separate buckets; webhook traffic cannot trigger address bans. */
export function admitRequest(
  headers: Headers,
  options: { trustProxy: boolean; bucket: IngressBucket; userId?: string | null }
): Admission {
  const limiter = rateLimiter();
  limiter.sweepIfDue();
  const address = pickClientIp(headers, options.trustProxy, null);

  // A webhook has no session, so a filled shared key must never block GitHub's deliveries.
  if (!address && options.bucket === "webhook") return { refused: false };

  // An address wins when one is known (TRUST_PROXY on). With none, prefer a validated user id, then the session
  // cookie. Only requests with none of the three fall back to the shared anonymous key.
  const identity = address ?? (options.userId ? `user:${options.userId}` : sessionCookieKey(headers));
  if (!identity) {
    const globalLimit = RATE_LIMITS.ingressGlobal;
    const result = limiter.check("ingress-global", globalLimit.limit, globalLimit.windowMs);
    return result.allowed ? { refused: false } : { refused: true, banned: false, retryAfterSeconds: result.retryAfterSeconds };
  }

  // Aggregate claims so forged cookies cannot multiply the ingress allowance; keep this separate from anonymous traffic.
  if (identity.startsWith("session:")) {
    const sessionLimit = RATE_LIMITS.ingressSessionGlobal;
    const result = limiter.check("ingress-session-global", sessionLimit.limit, sessionLimit.windowMs);
    if (!result.allowed) {
      return { refused: true, banned: false, retryAfterSeconds: result.retryAfterSeconds };
    }
  }

  if (options.bucket === "webhook") {
    const webhookLimit = RATE_LIMITS.ingressWebhook;
    const result = limiter.check(`ingress-webhook:${identity}`, webhookLimit.limit, webhookLimit.windowMs);
    return result.allowed ? { refused: false } : { refused: true, banned: false, retryAfterSeconds: result.retryAfterSeconds };
  }

  const ban = limiter.banRemainingMs(`ban:${identity}`);
  if (ban > 0) return { refused: true, banned: true, retryAfterSeconds: Math.ceil(ban / 1000) };

  const rules: [string, { limit: number; windowMs: number }][] = [["all", RATE_LIMITS.ingress]];
  if (options.bucket === "json") rules.push(["json", RATE_LIMITS.ingressJson]);
  if (options.bucket === "metrics") rules.push(["metrics", RATE_LIMITS.ingressMetrics]);
  for (const [name, rule] of rules) {
    const result = limiter.check(`ingress-${name}:${identity}`, rule.limit, rule.windowMs);
    if (result.allowed) continue;
    const refusals = limiter.countEvent(`refused:${identity}`, INGRESS_BAN.windowMs, INGRESS_BAN.refusals);
    if (refusals >= INGRESS_BAN.refusals) limiter.ban(`ban:${identity}`, INGRESS_BAN.banMs);
    return { refused: true, banned: false, retryAfterSeconds: result.retryAfterSeconds };
  }
  return { refused: false };
}

/** The short plain message for a refused request. Shared by the proxy and the route helper. */
export function refusalText(banned: boolean, retryAfterSeconds: number): string {
  const wait = `Wait ${retryAfterSeconds} second${retryAfterSeconds === 1 ? "" : "s"} and try again.`;
  return banned
    ? `Too many requests from this address. ${wait}`
    : `Too many requests. ${wait}`;
}
