import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { followBuildLog, type LogSource } from "@/components/build-log-stream";

class FakeSource implements LogSource {
  closed = false;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, (event: MessageEvent) => void>();
  constructor(readonly after: number) {}
  addEventListener(type: string, listener: (event: MessageEvent) => void) {
    this.listeners.set(type, listener);
  }
  emit(type: string, data: unknown = {}) {
    this.listeners.get(type)?.({ data: JSON.stringify(data) } as MessageEvent);
  }
  close() {
    this.closed = true;
  }
}

function follow() {
  const sources: FakeSource[] = [];
  let last = 0;
  const refresh = vi.fn();
  const stop = followBuildLog(
    () => {
      const source = new FakeSource(last);
      sources.push(source);
      return source;
    },
    (line) => {
      last = line.id;
    },
    refresh
  );
  return { sources, refresh, stop };
}

describe("followBuildLog", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("reopens a dropped stream after the last line it got", async () => {
    const { sources, refresh } = follow();
    sources[0].emit("log", { id: 7, at: "", level: "info", message: "building" });
    sources[0].onerror?.();
    expect(sources[0].closed).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sources.map((s) => s.after)).toEqual([0, 7]);
  });

  it("waits longer while the stream keeps failing", async () => {
    const { sources } = follow();
    sources[0].onerror?.();
    await vi.advanceTimersByTimeAsync(1_000);
    sources[1].onerror?.();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sources).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sources).toHaveLength(3);
  });

  it("does not reopen after the deployment finished or the page let go", async () => {
    const finished = follow();
    finished.sources[0].emit("state");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(finished.sources).toHaveLength(1);

    const left = follow();
    left.sources[0].onerror?.();
    left.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(left.sources).toHaveLength(1);
  });
});
