"use client";

/**
 * State for pages that are hidden on navigation and shown again, not rebuilt (cacheComponents).
 * Whatever a component copied into state is still there on the next visit, however old it is.
 */
import { useLayoutEffect, useRef, useState, type SetStateAction } from "react";

const same = (a: unknown, b: unknown) => Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b);

/** A value that starts as the server's and takes its newer one whenever that changes. */
export function useServerValue<T>(server: T) {
  const [state, setState] = useState({ seen: server, value: server });
  if (!same(state.seen, server)) setState({ seen: server, value: server });
  const setValue = (next: SetStateAction<T>) =>
    setState((s) => ({ ...s, value: typeof next === "function" ? (next as (value: T) => T)(s.value) : next }));
  return [state.value, setValue] as const;
}

/** Take the newer saved value of every field the person has not changed; keep the ones they have. */
export function mergeServerValues<T extends object>(form: T, base: T, seen: T, next: T): { form: T; base: T } {
  const merged = { form: { ...form }, base: { ...base } };
  for (const key of Object.keys(next) as (keyof T)[]) {
    if (same(seen[key], next[key])) continue;
    if (same(form[key], base[key])) merged.form[key] = next[key];
    merged.base[key] = next[key];
  }
  return merged;
}

/** The fields that differ from what was saved. Send only these, so a save cannot undo a newer one. */
export function changedFields<T extends object>(base: T, form: T): Partial<T> {
  return Object.fromEntries(
    (Object.keys(form) as (keyof T)[]).filter((key) => !same(base[key], form[key])).map((key) => [key, form[key]]),
  ) as Partial<T>;
}

/** Form fields over saved values: `form` is what is on screen, `base` is what was last known to be saved. */
export function useServerForm<T extends object>(server: T) {
  const [state, setState] = useState({ seen: server, base: server, form: server });
  if (!same(state.seen, server)) {
    setState({ seen: server, ...mergeServerValues(state.form, state.base, state.seen, server) });
  }
  return {
    form: state.form,
    base: state.base,
    setForm: (next: SetStateAction<T>) =>
      setState((s) => ({ ...s, form: typeof next === "function" ? (next as (form: T) => T)(s.form) : next })),
    /** These values are now saved. */
    markSaved: (saved: Partial<T>) => setState((s) => ({ ...s, base: { ...s.base, ...saved } })),
  };
}

/**
 * For an action that navigates away when it succeeds. Call the returned function just before moving
 * on: `reset` then runs as the page is hidden, or as it is shown again when the answer arrived while
 * it was already hidden. A request still in flight is never reset, so it cannot be started twice.
 */
export function useResetAfterLeaving(reset: () => void): () => void {
  const left = useRef(false);
  const latest = useRef(reset);
  useLayoutEffect(() => {
    latest.current = reset;
  });
  useLayoutEffect(() => {
    const run = () => {
      if (!left.current) return;
      left.current = false;
      latest.current();
    };
    run();
    return run;
  }, []);
  return () => {
    left.current = true;
  };
}
