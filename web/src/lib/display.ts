/**
 * Reading choices: typeface, text size, contrast, transparency and how log
 * timestamps are written. The account has no column for them, so they are kept
 * in this browser (localStorage) and are never sent to the server. Pure, so the
 * settings page and the script that runs before first paint read the same lists.
 */

/** The first value of every list is the default. */
export const TYPEFACES = ["default", "legible", "dyslexia"] as const;
export const TEXT_SIZES = ["default", "large", "larger"] as const;
export const CONTRASTS = ["system", "more"] as const;
export const TRANSPARENCIES = ["system", "reduce"] as const;
export const LOG_TIMES = ["default", "24h", "12h", "utc", "relative"] as const;

export type Typeface = (typeof TYPEFACES)[number];
export type TextSize = (typeof TEXT_SIZES)[number];
export type Contrast = (typeof CONTRASTS)[number];
export type Transparency = (typeof TRANSPARENCIES)[number];
export type LogTime = (typeof LOG_TIMES)[number];

export type Display = {
  typeface: Typeface;
  textSize: TextSize;
  contrast: Contrast;
  transparency: Transparency;
  logTime: LogTime;
};

export const DEFAULT_DISPLAY: Display = {
  typeface: "default",
  textSize: "default",
  contrast: "system",
  transparency: "system",
  logTime: "default",
};

/** The localStorage key. The value is a JSON object of the choices. */
export const DISPLAY_KEY = "egg_display";

/** The choices that are applied as attributes on <html>. Log timestamps are formatted where they are drawn. */
const ATTRIBUTES = [
  ["typeface", "data-typeface", TYPEFACES],
  ["textSize", "data-text-size", TEXT_SIZES],
  ["contrast", "data-contrast", CONTRASTS],
  ["transparency", "data-transparency", TRANSPARENCIES],
] as const;

const oneOf = <T extends string>(list: readonly T[], v: unknown): T =>
  typeof v === "string" && (list as readonly string[]).includes(v) ? (v as T) : list[0];

/** Read the stored text back. Anything missing or unknown is the default. */
export function parseDisplay(raw: string | null | undefined): Display {
  let value: unknown = null;
  try {
    value = raw ? JSON.parse(raw) : null;
  } catch {
    value = null;
  }
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    typeface: oneOf(TYPEFACES, v.typeface),
    textSize: oneOf(TEXT_SIZES, v.textSize),
    contrast: oneOf(CONTRASTS, v.contrast),
    transparency: oneOf(TRANSPARENCIES, v.transparency),
    logTime: oneOf(LOG_TIMES, v.logTime),
  };
}

/** The attributes for <html>. A default is null, meaning the attribute is removed. */
export function displayAttributes(d: Display): Record<string, string | null> {
  return Object.fromEntries(ATTRIBUTES.map(([key, name, list]) => [name, d[key] === list[0] ? null : d[key]]));
}

/**
 * The part of the before-paint script that sets those attributes, so nothing
 * flashes. It has its own try, so blocked storage never stops the theme, and it
 * sets only values from the lists above.
 */
export function displayBootScript(): string {
  const table = JSON.stringify(ATTRIBUTES.map(([key, name, list]) => [key, name, list.slice(1)]));
  return (
    `try{var q=JSON.parse(localStorage.getItem("${DISPLAY_KEY}"));` +
    `${table}.forEach(function(a){if(a[2].indexOf(q[a[0]])>-1)document.documentElement.setAttribute(a[1],q[a[0]])})}catch(e){}`
  );
}
