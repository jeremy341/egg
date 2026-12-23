/** Which "What's new" entry this browser has already been shown. */
const KEY = "egg:whats-new-seen";

const listeners = new Set<() => void>();
/** Kept for the page's lifetime, so the dot still clears when storage is blocked or full. */
let marked: string | null = null;

export function readSeen(): string | null {
  if (marked) return marked;
  try {
    return window.localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function markSeen(id: string): void {
  marked = id;
  try {
    window.localStorage.setItem(KEY, id);
  } catch {
    // Storage is unavailable: the dot comes back after a reload, nothing else is lost.
  }
  listeners.forEach((listener) => listener());
}

/** For useSyncExternalStore: changes made here and in other tabs. */
export function subscribeSeen(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}
