import { describe, expect, it } from "vitest";
import { appendActivityPage } from "@/components/activity-append";

const page = (ids: number[], total: number | null = null) => ({
  items: ids.map((id) => ({ id })),
  total,
  nextCursor: `after-${ids.at(-1)}`,
});

describe("appendActivityPage", () => {
  it("adds the next page under the rows it was asked from", () => {
    const shown = page([3, 2], 5);
    const merged = appendActivityPage(shown, shown, page([2, 1]));
    expect(merged.items.map((i) => i.id)).toEqual([3, 2, 1]);
    expect(merged.total).toBe(5);
    expect(merged.nextCursor).toBe("after-1");
  });

  it("drops a late page once the filters have replaced the list", () => {
    const old = page([9, 8]);
    const filtered = page([5]);
    expect(appendActivityPage(filtered, old, page([7]))).toBe(filtered);
  });
});
