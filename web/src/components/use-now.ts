"use client";

import { useEffect, useState } from "react";
import { visibleInterval } from "@/components/visible-interval";

/** The current time, refreshed every `everyMs` while `active`, for ages such as "3m ago". */
export function useNow(active: boolean, everyMs = 5000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const tick = () => setNow(Date.now());
    // At once, so turning ages on does not count from when the page loaded.
    const first = setTimeout(tick, 0);
    const stop = visibleInterval(tick, everyMs);
    return () => {
      clearTimeout(first);
      stop();
    };
  }, [active, everyMs]);
  return now;
}
