"use client";

import { lazy, Suspense, type ComponentProps } from "react";
import type { BklitTimeSeries } from "@/components/charts/bklit-kit";

const Chart = lazy(() => import("@/components/charts/bklit-kit").then((kit) => ({ default: kit.BklitTimeSeries })));

/**
 * BklitTimeSeries, fetched when a page actually draws one. The chart only draws in the browser, after
 * it has measured its box, so an empty box of the same height stands in until the code arrives.
 */
export function LazyTimeSeries(props: ComponentProps<typeof BklitTimeSeries> & { height: number }) {
  return (
    <Suspense fallback={<div style={{ height: props.height }} />}>
      <Chart {...props} />
    </Suspense>
  );
}
