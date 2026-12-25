import { describe, expect, it } from "vitest";
import { CELL, MARKINGS, SHELL_H, SHELL_W, cellsPath, glyphCells, markingOf, shellCells } from "./shell";

const HASHES = ["7c2f9ab", "5e1b803", "2a94d7c", "c03f6e1", "91d8a42", "4be71c0"];

describe("egg markings", () => {
  it("draws the same egg for the same hash", () => {
    for (const hash of HASHES) {
      expect([...shellCells(hash).dark]).toEqual([...shellCells(hash).dark]);
    }
  });

  it("draws a different egg for each hash", () => {
    const drawn = new Set(HASHES.map((h) => cellsPath(shellCells(h).dark)));
    expect(drawn.size).toBe(HASHES.length);
  });

  it("uses every kind of marking, picked by the first digit", () => {
    expect(new Set([..."0123456789abcdef"].map(markingOf))).toEqual(new Set(MARKINGS));
    expect(markingOf("7c2f9ab")).toBe("blotched");
  });

  it("keeps every cell on the grid and never marks a cell twice", () => {
    for (const hash of HASHES) {
      const { dark, soft } = shellCells(hash);
      expect(dark.size).toBeGreaterThan(20);
      for (const cell of dark) expect(soft.has(cell)).toBe(false);
      for (const cell of [...dark, ...soft]) {
        const [x, y] = cell.split(",").map(Number);
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x * CELL).toBeLessThan(SHELL_W);
        expect(y).toBeGreaterThanOrEqual(0);
        expect(y * CELL).toBeLessThan(SHELL_H);
      }
    }
  });
});

describe("cell paths", () => {
  it("joins neighbours in a row into one bar", () => {
    expect(cellsPath(["2,1", "1,1", "4,1"])).toBe("M8 8h16v8h-16zM32 8h8v8h-8z");
  });

  it("centres a drawing on the shell", () => {
    const xs = [...glyphCells(["###", "#.#"])].map((c) => Number(c.split(",")[0]));
    expect(Math.min(...xs) + Math.max(...xs)).toBe(24);
  });
});
