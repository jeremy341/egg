import { describe, expect, it, vi } from "vitest";
import { latestOnly } from "@/components/latest-only";

const deferred = () => {
  let resolve!: (value: string) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe("latestOnly", () => {
  it("drops a reply or failure that a later request has overtaken", async () => {
    const run = latestOnly();
    const onValue = vi.fn();
    const onError = vi.fn();
    const first = deferred();
    const second = deferred();
    const third = deferred();
    const runs = [first, second, third].map((d) => run(d.promise, onValue, onError));
    third.resolve("c");
    first.resolve("a");
    second.reject(new Error("late"));
    await Promise.all(runs);
    expect(onValue.mock.calls).toEqual([["c"]]);
    expect(onError).not.toHaveBeenCalled();
  });
});
