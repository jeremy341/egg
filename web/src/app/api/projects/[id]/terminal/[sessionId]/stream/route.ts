import type { NextRequest } from "next/server";
import { requireProjectFeature } from "@/server/permission-guards";
import { authed, handle, notFound } from "@/server/http";
import { isSessionId, terminals, type CloseReason } from "@/server/terminal";

type Ctx = { params: Promise<{ id: string; sessionId: string }> };

const HEARTBEAT_MS = 15_000;
/** Bytes the stream may hold for a slow reader before the reader is dropped (it reconnects and resumes from the buffer). */
const HIGH_WATER_BYTES = 256 * 1024;
const DROP_SLOW_READER_BYTES = 2 * 1024 * 1024;
const encoder = new TextEncoder();

/** SSE sends `ready`, base64 `out` (including a buffered tail), `end`, and 15-second pings.
 * `?since=<offset>` asks for only the output after that many bytes; `ready` says where the replay starts.
 * Owner-only; terminal bytes are never logged.
 */
export const GET = handle<Ctx>(async (req: NextRequest, { params }) => {
  const user = await authed();
  const { id, sessionId } = await params;
  // The terminal switch is read on every call, so turning it off stops input and output at once.
  await requireProjectFeature(user.id, id, "terminal");
  if (!isSessionId(sessionId)) throw notFound("Terminal session not found");
  const raw = req.nextUrl.searchParams.get("since");
  const since = raw !== null && /^\d{1,15}$/.test(raw) ? Number(raw) : undefined;

  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let finished = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let unsubscribe = () => {};
  const queued: Uint8Array[] = [];

  const stop = () => {
    if (finished) return;
    finished = true;
    if (heartbeat) clearInterval(heartbeat);
    unsubscribe();
    try {
      controller?.close();
    } catch {
      // Already closed by the client going away.
    }
  };
  const write = (text: string) => {
    const bytes = encoder.encode(text);
    if (!controller) {
      queued.push(bytes);
      return;
    }
    try {
      controller.enqueue(bytes);
      // A reader that cannot keep up must not make the server hold unbounded output.
      if (controller.desiredSize !== null && controller.desiredSize < -DROP_SLOW_READER_BYTES) stop();
    } catch {
      stop();
    }
  };
  const event = (name: string, data: string) => write(`event: ${name}\ndata: ${data}\n\n`);
  const end = (reason: CloseReason) => {
    event("end", JSON.stringify({ reason }));
    stop();
  };

  // Subscribing before the Response exists means a missing or foreign session
  // is a plain 404 JSON error instead of a stream that fails. Nothing can arrive
  // while subscribe() runs, so `ready` and the replay are still first.
  const sub = terminals().subscribe(
    user.id,
    id,
    sessionId,
    { onData: (chunk) => event("out", chunk.toString("base64")), onEnd: end },
    since
  );
  if ("ended" in sub) {
    event("ready", "{}");
    end(sub.ended);
  } else {
    unsubscribe = sub.unsubscribe;
    event("ready", JSON.stringify({ from: sub.from, reset: sub.reset, replay: sub.replay.length }));
    if (sub.replay.length > 0) event("out", sub.replay.toString("base64"));
  }

  req.signal.addEventListener("abort", stop, { once: true });

  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      for (const bytes of queued) c.enqueue(bytes);
      queued.length = 0;
      if (finished) {
        try {
          c.close();
        } catch {
          // Nothing to do.
        }
        return;
      }
      heartbeat = setInterval(() => write(": ping\n\n"), HEARTBEAT_MS);
    },
    cancel: stop,
  }, { highWaterMark: HIGH_WATER_BYTES, size: (chunk) => chunk.byteLength });

  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
});
