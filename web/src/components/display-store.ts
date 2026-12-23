"use client";

import { useMemo, useSyncExternalStore } from "react";
import { DISPLAY_KEY, displayAttributes, parseDisplay, type Display } from "@/lib/display";

/** Browser-side store for the reading choices (see lib/display). */

const CHANGED = "egg:display";

// What to use when the browser will not let the page store anything: the choice lasts until reload.
let unsaved: string | null = null;

function raw(): string {
  if (unsaved !== null) return unsaved;
  try {
    return window.localStorage.getItem(DISPLAY_KEY) ?? "";
  } catch {
    return "";
  }
}

function apply(display: Display) {
  const root = document.documentElement;
  for (const [name, value] of Object.entries(displayAttributes(display))) {
    if (value === null) root.removeAttribute(name);
    else root.setAttribute(name, value);
  }
}

/** Apply a change now and keep it. False when the browser refused to store it. */
export function storeDisplay(change: Partial<Display>): boolean {
  const next: Display = { ...parseDisplay(raw()), ...change };
  const text = JSON.stringify(next);
  let stored = true;
  try {
    window.localStorage.setItem(DISPLAY_KEY, text);
    unsaved = null;
  } catch {
    unsaved = text;
    stored = false;
  }
  apply(next);
  window.dispatchEvent(new Event(CHANGED));
  return stored;
}

function subscribe(onChange: () => void) {
  // A change made in another tab.
  const onStorage = (e: StorageEvent) => {
    if (e.key !== DISPLAY_KEY && e.key !== null) return;
    apply(parseDisplay(raw()));
    onChange();
  };
  window.addEventListener(CHANGED, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGED, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

/** The current choices. The server render and the first client render see the defaults. */
export function useDisplay(): Display {
  const text = useSyncExternalStore(subscribe, raw, () => "");
  return useMemo(() => parseDisplay(text), [text]);
}
