import { HttpError } from "@/server/http";

/**
 * A dashboard file download is read into memory whole (up to the 50 MB limit, more while it is
 * decoded) and stays there until the browser has taken it. These bound how many are held at once.
 */
export const DOWNLOAD_SLOTS = 3;
/** So one person with slow connections cannot hold every slot. */
export const DOWNLOAD_SLOTS_PER_USER = 2;
/** After this a download nobody finishes reading is dropped. */
export const DOWNLOAD_MAX_MS = 10 * 60_000;

const CHUNK = 64 * 1024;
const held: string[] = [];

/** Reserve a slot, or throw 429. The returned function frees it and may be called more than once. */
export function takeDownloadSlot(userId: string): () => void {
  if (held.length >= DOWNLOAD_SLOTS || held.filter((id) => id === userId).length >= DOWNLOAD_SLOTS_PER_USER) {
    throw new HttpError(429, "Other downloads are still running. Try again when one has finished.", "download_busy", {
      "Retry-After": "10",
    });
  }
  held.push(userId);
  let free = false;
  return () => {
    if (free) return;
    free = true;
    held.splice(held.indexOf(userId), 1);
  };
}

/** The file as a response body. Its memory and slot are freed once it is read, cancelled or too old. */
export function downloadBody(bytes: Buffer, release: () => void, maxMs = DOWNLOAD_MAX_MS): ReadableStream<Uint8Array> {
  let data: Buffer | null = bytes;
  let offset = 0;
  let timer: ReturnType<typeof setTimeout>;
  const finish = () => {
    data = null;
    clearTimeout(timer);
    release();
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setTimeout(() => {
        finish();
        controller.error(new Error("The download took too long."));
      }, maxMs);
      timer.unref?.();
    },
    pull(controller) {
      if (!data) return;
      // A copy, so a piece still waiting to be sent does not keep the whole file alive.
      const chunk = new Uint8Array(data.subarray(offset, offset + CHUNK));
      offset += chunk.length;
      if (chunk.length > 0) controller.enqueue(chunk);
      if (offset >= data.length) {
        finish();
        controller.close();
      }
    },
    cancel: finish,
  });
}
