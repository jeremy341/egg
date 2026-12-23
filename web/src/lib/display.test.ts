import { describe, expect, it } from "vitest";
import {
  CONTRASTS,
  DEFAULT_DISPLAY,
  DISPLAY_KEY,
  TEXT_SIZES,
  TRANSPARENCIES,
  TYPEFACES,
  displayAttributes,
  parseDisplay,
  type Display,
} from "@/lib/display";
import { bootScript } from "@/lib/preferences";

describe("the reading choices kept in the browser", () => {
  it("reads back what was stored, and takes the default for anything missing or unknown", () => {
    const d: Display = { typeface: "legible", textSize: "larger", contrast: "more", transparency: "reduce", logTime: "utc" };
    expect(parseDisplay(JSON.stringify(d))).toEqual(d);
    expect(parseDisplay(JSON.stringify({ textSize: "large", typeface: "wingdings" }))).toEqual({ ...DEFAULT_DISPLAY, textSize: "large" });
    for (const raw of [null, undefined, "", "not json", "null", "7", '"legible"']) expect(parseDisplay(raw), String(raw)).toEqual(DEFAULT_DISPLAY);
  });
  it("sets an attribute only for a choice that is not the default", () => {
    expect(Object.values(displayAttributes(DEFAULT_DISPLAY))).toEqual([null, null, null, null]);
    expect(displayAttributes({ ...DEFAULT_DISPLAY, typeface: "dyslexia", transparency: "reduce", logTime: "12h" })).toEqual({
      "data-typeface": "dyslexia",
      "data-text-size": null,
      "data-contrast": null,
      "data-transparency": "reduce",
    });
  });
});

describe("the reading choices before paint", () => {
  function run(stored: string | null | (() => never), cookie = "") {
    const attrs = new Map<string, string>();
    const classes = new Set<string>();
    const document = {
      cookie,
      documentElement: {
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        classList: { remove: () => {}, add: (c: string) => classes.add(c) },
      },
    };
    const localStorage = {
      getItem: (k: string) => (typeof stored === "function" ? stored() : k === DISPLAY_KEY ? stored : null),
      setItem: () => {},
    };
    new Function("document", "localStorage", "matchMedia", bootScript())(document, localStorage, () => ({ matches: false }));
    return { attrs, classes };
  }
  const expected = (d: Display) => Object.fromEntries(Object.entries(displayAttributes(d)).filter(([, v]) => v !== null));

  it("sets the same attributes as displayAttributes, with no account cookie at all", () => {
    for (const typeface of TYPEFACES) {
      for (const textSize of TEXT_SIZES) {
        for (const contrast of CONTRASTS) {
          for (const transparency of TRANSPARENCIES) {
            const d: Display = { ...DEFAULT_DISPLAY, typeface, textSize, contrast, transparency };
            expect(Object.fromEntries(run(JSON.stringify(d)).attrs)).toEqual(expected(d));
          }
        }
      }
    }
  });
  it("sets nothing from unknown or broken values", () => {
    for (const raw of [null, "nope", "null", JSON.stringify({ typeface: "default", textSize: "huge", contrast: 1 })]) {
      expect(run(raw).attrs.size, String(raw)).toBe(0);
    }
  });
  it("still applies the theme when storage is blocked", () => {
    const blocked = () => {
      throw new Error("SecurityError");
    };
    const { attrs, classes } = run(blocked, `egg_prefs=${encodeURIComponent("match=0&preset=nord&density=compact")}`);
    expect(Object.fromEntries(attrs)).toEqual({ "data-density": "compact", "data-theme-preset": "nord" });
    expect([...classes]).toEqual(["dark"]);
  });
});
