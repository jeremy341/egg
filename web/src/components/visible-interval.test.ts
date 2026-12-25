import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { visibleInterval } from "./visible-interval";

describe("visibleInterval", () => {
  let page: EventTarget & { hidden: boolean };
  const show = (visible: boolean) => {
    page.hidden = !visible;
    page.dispatchEvent(new Event("visibilitychange"));
  };

  beforeEach(() => {
    vi.useFakeTimers();
    page = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal("document", page);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does not tick while hidden and catches up once on return", () => {
    const tick = vi.fn();
    const stop = visibleInterval(tick, 1000);
    vi.advanceTimersByTime(1000);
    expect(tick).toHaveBeenCalledTimes(1);
    show(false);
    vi.advanceTimersByTime(5000);
    expect(tick).toHaveBeenCalledTimes(1);
    show(true);
    expect(tick).toHaveBeenCalledTimes(2);
    stop();
  });

  it("does nothing on return when no tick was missed, or after it is stopped", () => {
    const tick = vi.fn();
    const stop = visibleInterval(tick, 1000);
    show(false);
    show(true);
    expect(tick).not.toHaveBeenCalled();
    show(false);
    vi.advanceTimersByTime(1000);
    stop();
    show(true);
    vi.advanceTimersByTime(5000);
    expect(tick).not.toHaveBeenCalled();
  });
});
