import { describe, expect, it } from "vitest";
import { INK, SPECIES, TEXT_DIM } from "./creatures";
import { blend, contrast, hexToRgb, type RGB } from "./sim";

const chick = SPECIES[0];

describe("the chicken", () => {
  it("has rectangular frames with cells in them", () => {
    expect(chick.frames.length).toBeGreaterThan(0);
    for (const frame of chick.frames) {
      expect(frame.length).toBeGreaterThan(0);
      for (const row of frame) expect(row.length, row).toBe(frame[0].length);
      expect(frame.join("")).toMatch(/[1-5]/);
    }
  });
});

/**
 * The text under a chicken. The worst case is the brightest thing the field can draw under the
 * words: a core cell (or a character) at the dimmed strength, on the page colour. The text colours
 * are the tokens in globals.css (--muted-foreground on --background, both themes).
 */
describe("text under a chicken", () => {
  const PAGE = { dark: [10, 10, 10] as RGB, light: [255, 255, 255] as RGB };
  const MUTED = { dark: [161, 161, 161] as RGB, light: [77, 77, 77] as RGB };

  it.each(["dark", "light"] as const)("keeps at least 4.5:1 for the muted text on the %s page", (theme) => {
    let worst = Infinity;
    const under = [...chick.ramp[theme], INK[theme]];
    for (const hex of under) {
      const behind = blend(hexToRgb(hex), PAGE[theme], TEXT_DIM);
      worst = Math.min(worst, contrast(MUTED[theme], behind));
    }
    expect(worst).toBeGreaterThanOrEqual(4.5);
  });
});
