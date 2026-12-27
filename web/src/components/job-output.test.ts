import { describe, expect, it } from "vitest";
import { settleOutput } from "@/components/job-output";

type Panel = { id: string; lines: string[] | null };

describe("settleOutput", () => {
  const answer: Panel = { id: "a", lines: ["done"] };

  it("fills the panel that asked", () => {
    expect(settleOutput<Panel>({ id: "a", lines: null }, answer)).toBe(answer);
  });

  it("does not reopen a closed panel or replace another job's", () => {
    expect(settleOutput(null, answer)).toBeNull();
    const other: Panel = { id: "b", lines: null };
    expect(settleOutput(other, answer)).toBe(other);
  });
});
