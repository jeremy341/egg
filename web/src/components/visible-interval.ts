/**
 * setInterval for polling: ticks are skipped while the tab is hidden, and a tab that comes back
 * after missing one ticks at once. Returns the function that stops it, for an effect to return.
 */
export function visibleInterval(tick: () => void, ms: number): () => void {
  let missed = false;
  const timer = setInterval(() => {
    if (document.hidden) missed = true;
    else tick();
  }, ms);
  const onVisibility = () => {
    if (document.hidden || !missed) return;
    missed = false;
    tick();
  };
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}
