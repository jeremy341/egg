import { HttpError } from "@/server/http";

/** Enforces the byte cap while streaming, regardless of Content-Length or transfer encoding. */
export type ReadBytesOptions = {
  /** Receives each chunk before it is stored, for example to update an HMAC. */
  onChunk?: (chunk: Uint8Array) => void;
  /** Return 408 after this long without new bytes; unset means no idle timeout. */
  idleTimeoutMs?: number;
  /** A total deadline also stops slow trickles that keep resetting the idle timeout. */
  deadlineMs?: number;
};

/** Reads a request or fetch response. */
export async function readBytesLimited(req: Pick<Request, "headers" | "body">, maxBytes: number, opts: ReadBytesOptions = {}): Promise<Buffer> {
  const tooLarge = () => new HttpError(413, "That request is too large.", "too_large");
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  if (!req.body) return Buffer.alloc(0);

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const endsAt = opts.deadlineMs ? Date.now() + opts.deadlineMs : null;
  try {
    for (;;) {
      let next: ReadableStreamReadResult<Uint8Array>;
      // Wait for the next chunk no longer than the idle timeout, and never past the overall deadline.
      const left = endsAt === null ? Infinity : endsAt - Date.now();
      if (left <= 0) {
        // Checked here, not only by the timer: a chunk that is already waiting would win the race below every time.
        await reader.cancel().catch(() => {});
        throw new HttpError(408, "The request body arrived too slowly.", "timeout");
      }
      const wait = Math.min(opts.idleTimeoutMs || Infinity, left);
      if (Number.isFinite(wait)) {
        const idle = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new HttpError(408, "The request body arrived too slowly.", "timeout")),
            wait
          );
        });
        try {
          next = await Promise.race([reader.read(), idle]);
        } catch (err) {
          await reader.cancel().catch(() => {});
          throw err;
        } finally {
          clearTimeout(timer);
        }
      } else {
        next = await reader.read();
      }
      const { done, value } = next;
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      opts.onChunk?.(value);
      chunks.push(value);
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

/** Bounds concurrent reads so unauthenticated uploads cannot exceed `max` buffered bodies per process. */
export class InFlightLimit {
  private active = 0;
  private epoch = 0;

  constructor(readonly max: number) {}

  acquire(): (() => void) | null {
    if (this.active >= this.max) return null;
    this.active++;
    const epoch = this.epoch;
    let held = true;
    return () => {
      if (!held || epoch !== this.epoch) return;
      held = false;
      this.active--;
    };
  }

  get inFlight(): number {
    return this.active;
  }

  /** Reset the gate between tests. */
  reset(): void {
    this.active = 0;
    this.epoch++;
  }
}

/** Per-address gate for concurrent unauthenticated webhook body reads. */
export const webhookBodyReads = new InFlightLimit(4);

/** Prevents one trusted address from occupying the shared unauthenticated read budget. */
export class KeyedInFlight {
  private readonly active = new Map<string, number>();
  private epoch = 0;

  constructor(readonly perKey: number) {}

  acquire(key: string): (() => void) | null {
    const n = this.active.get(key) ?? 0;
    if (n >= this.perKey) return null;
    this.active.set(key, n + 1);
    const epoch = this.epoch;
    let held = true;
    return () => {
      if (!held || epoch !== this.epoch) return;
      held = false;
      const left = (this.active.get(key) ?? 1) - 1;
      if (left <= 0) this.active.delete(key);
      else this.active.set(key, left);
    };
  }

  /** Reset the per-key gate between tests. */
  reset(): void {
    this.active.clear();
    this.epoch++;
  }

  get size(): number {
    return this.active.size;
  }

  inFlight(key: string): number {
    return this.active.get(key) ?? 0;
  }
}

/** Optional idle timeout and total deadline for a body read. */
export type ReadTiming = Pick<ReadBytesOptions, "idleTimeoutMs" | "deadlineMs">;

export async function readTextLimited(req: Request, maxBytes: number, opts: ReadTiming = {}): Promise<string> {
  return (await readBytesLimited(req, maxBytes, opts)).toString("utf8");
}

/** Default JSON cap for signed-in routes; uploads use route-specific limits. */
export const JSON_BODY_LIMIT = 256 * 1024;

/** Reads bounded JSON; malformed bodies return 400 unless an optional fallback is provided. */
export async function readJsonLimited(
  req: Request,
  opts: { maxBytes?: number; fallback?: unknown } & ReadTiming = {}
): Promise<unknown> {
  const text = await readTextLimited(req, opts.maxBytes ?? JSON_BODY_LIMIT, {
    idleTimeoutMs: opts.idleTimeoutMs,
    deadlineMs: opts.deadlineMs,
  });
  try {
    return JSON.parse(text);
  } catch {
    if ("fallback" in opts) return opts.fallback;
    throw new HttpError(400, "Request body must be JSON", "bad_json");
  }
}
