import { describe, expect, it } from "vitest";
import { formatMs } from "./_components/view";

describe("the targets", () => {
  it("writes times in plain units", () => {
    expect(formatMs(312)).toBe("312 ms");
    expect(formatMs(2400)).toBe("2.4 s");
  });
});
