import type { LogLine } from "@/components/build-logs";

export type LogSource = {
  addEventListener(type: string, listener: (event: MessageEvent) => void): void;
  close(): void;
  onerror: ((...args: never[]) => unknown) | null;
};

const RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

/**
 * Follows a running deployment's log. A dropped stream (a network blip, or the server's time limit) is
 * opened again; `open` is asked each time, so it can resume after the last line received. Ends when the
 * server reports the final state, or when the returned function is called.
 */
export function followBuildLog(open: () => LogSource, onLine: (line: LogLine) => void, onRefresh: () => void): () => void {
  let source: LogSource;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = RETRY_MS;
  const connect = () => {
    const es = (source = open());
    es.addEventListener("log", (e) => {
      delay = RETRY_MS;
      onLine(JSON.parse(e.data) as LogLine);
    });
    es.addEventListener("state", () => {
      es.close();
      onRefresh();
    });
    es.onerror = () => {
      es.close();
      // The deployment may have ended while the connection was down.
      onRefresh();
      timer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, MAX_RETRY_MS);
    };
  };
  connect();
  return () => {
    clearTimeout(timer);
    source.close();
  };
}
