import { describe, expect, it } from "vitest";
import { cursorKey, withCtrl } from "@/components/terminal-keys";
import { findMatches, type SearchBuffer } from "@/components/terminal-search";

/** Rows of text; a row starting with "+" continues the one above. "界" is a wide (two cell) character. */
function buffer(rows: string[]): SearchBuffer {
  const lines = rows.map((row) => {
    const isWrapped = row.startsWith("+");
    const cells = [...(isWrapped ? row.slice(1) : row)].flatMap((ch) =>
      ch === "界"
        ? [{ chars: ch, width: 2 }, { chars: "", width: 0 }]
        : [{ chars: ch, width: 1 }]
    );
    return {
      isWrapped,
      length: cells.length,
      getCell: (x: number) => cells[x] && { getChars: () => cells[x].chars, getWidth: () => cells[x].width },
    };
  });
  return { length: lines.length, getLine: (y) => lines[y] };
}

describe("terminal keys", () => {
  it("sends cursor keys for the mode the program asked for", () => {
    expect(cursorKey("up", false)).toBe("\x1b[A");
    expect(cursorKey("up", true)).toBe("\x1bOA");
    expect(cursorKey("left", true, true)).toBe("\x1b[1;5D");
  });

  it("turns a typed character into its control character and leaves pastes alone", () => {
    expect(withCtrl("c")).toBe("\x03");
    expect(withCtrl("Z")).toBe("\x1a");
    expect(withCtrl("[")).toBe("\x1b");
    expect(withCtrl("1")).toBe("1");
    expect(withCtrl("cd")).toBe("cd");
  });
});

describe("terminal search", () => {
  it("finds every match, ignoring case", () => {
    expect(findMatches(buffer(["Error: error"]), 20, "error")).toEqual([
      { row: 0, col: 0, length: 5 },
      { row: 0, col: 7, length: 5 },
    ]);
    expect(findMatches(buffer(["abc"]), 20, "")).toEqual([]);
  });

  it("finds a word the terminal wrapped onto the next row", () => {
    expect(findMatches(buffer(["xx", "abcd", "+efgh"]), 4, "cdef")).toEqual([{ row: 1, col: 2, length: 4 }]);
  });

  it("counts cells, not characters, after a wide character", () => {
    expect(findMatches(buffer(["界ab"]), 10, "ab")).toEqual([{ row: 0, col: 2, length: 2 }]);
  });
});
