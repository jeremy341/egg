/**
 * The token names of a colour theme and how they become CSS variables. Kept apart from custom-theme:
 * the light/dark button on every page needs these, and a bundle takes a module whole, so importing
 * them from there also shipped the theme editor's derivation, contrast and file rules.
 */

import { isHexColor } from "@/lib/theme-color";

/**
 * Every colour a theme sets, in globals.css names without the leading `--`.
 * This is the same list a built-in theme block writes out. The ORDER IS PART
 * OF THE FORMAT: the cookie and the `--ct-<n>` variables use the position, so
 * add new tokens at the end and never reorder.
 */
export const THEME_TOKENS = [
  "ds-background-100", "ds-background-200",
  "ds-gray-100", "ds-gray-200", "ds-gray-300", "ds-gray-400", "ds-gray-500",
  "ds-gray-600", "ds-gray-700", "ds-gray-800", "ds-gray-900", "ds-gray-1000",
  "ds-gray-alpha-100", "ds-gray-alpha-200", "ds-gray-alpha-300", "ds-gray-alpha-400", "ds-gray-alpha-500", "ds-gray-alpha-600",
  "ds-blue-100", "ds-blue-700", "ds-blue-900",
  "ds-red-100", "ds-red-800", "ds-red-900",
  "ds-green-100", "ds-green-900",
  "ds-teal-600", "ds-teal-900",
  "ds-amber-100", "ds-amber-700", "ds-amber-900",
  "ds-focus-color",
  "foreground", "muted-foreground", "subtle-foreground",
  "primary", "primary-foreground",
  "brand", "brand-foreground", "brand-soft", "brand-text",
  "link", "selected",
  "success", "warning", "destructive", "destructive-foreground",
  "status-ready", "status-building", "status-error",
  "pixel-dot", "skeleton-highlight",
  "selected-foreground", "primary-hover",
] as const;

export type ThemeTokenName = (typeof THEME_TOKENS)[number];
export type ThemeTokens = Record<ThemeTokenName, string>;

/** The name of the CSS variable the pre-paint script sets for a token: `--ct-<position>`. */
export const customVarName = (index: number) => `--ct-${index}`;

/**
 * `--ct-<n>` for every token, as the pre-paint script and the app set them, or
 * null unless every colour is present and a valid hex. All or nothing: a
 * half-applied theme would be unreadable.
 */
export function customVars(tokens: Partial<Record<string, unknown>> | null | undefined): Record<string, string> | null {
  if (!tokens) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < THEME_TOKENS.length; i++) {
    const v = tokens[THEME_TOKENS[i]];
    if (!isHexColor(v)) return null;
    out[customVarName(i)] = v;
  }
  return out;
}
