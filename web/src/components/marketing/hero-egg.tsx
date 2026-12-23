"use client";

import { useEffect, useRef, useState } from "react";
import { EggMark } from "@/components/egg-mark";

/**
 * The egg at hero size, in 3D. The flat mark is what the static HTML contains; it stays for visitors
 * who prefer reduced motion or save data, and for browsers without hardware-accelerated WebGL. Everyone
 * else gets the three.js version, loaded after the page has painted. Decorative, so it is hidden from
 * assistive technology.
 *
 * mode: pending (the 3D egg may still come), 3d (it is on screen) or flat (the mark is the egg). While
 * pending, the flat mark fades in after a delay (home.css), so a slow or missing 3D library never
 * leaves the right side empty.
 */
type Mode = "pending" | "3d" | "flat";

/** If the 3D egg takes longer than this, the flat one has already faded in (see the CSS delay). */
const FLAT_APPEARS_MS = 1600;

export function HeroEgg() {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [mode, setMode] = useState<Mode>("pending");

  useEffect(() => {
    const element = host.current;
    const target = canvas.current;
    if (!element || !target) return;
    const root = document.documentElement;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    if (
      matchMedia("(prefers-reduced-motion: reduce)").matches ||
      root.dataset.motion === "reduce" ||
      connection?.saveData
    ) {
      // Answered in a microtask, not inside the effect body: nothing here waits for the 3D library.
      let stale = false;
      queueMicrotask(() => {
        if (!stale) setMode("flat");
      });
      return () => {
        stale = true;
      };
    }

    const mounted = performance.now();
    const cleanups: (() => void)[] = [];
    let gone = false;
    const flat = () => {
      setMode("flat");
      for (const cleanup of cleanups.splice(0)) cleanup();
    };

    async function load() {
      try {
        const { createEggScene } = await import("./hero-egg-scene");
        if (gone || !element || !target) return;
        const hero = element.closest("section") ?? element;
        const scene = createEggScene({
          canvas: target,
          tone: root.classList.contains("dark") ? "white" : "black",
          // A late arrival would blow the already visible flat mark apart, so it starts assembled instead.
          entrance: performance.now() - mounted < FLAT_APPEARS_MS,
          spread: () => Math.max(0, -hero.getBoundingClientRect().top) / (hero.clientHeight * 0.7),
          onFirstFrame: () => setMode("3d"),
          onContextLost: flat,
        });
        cleanups.push(() => scene.dispose());

        let visible = true;
        const run = () => scene.setRunning(visible && !document.hidden);
        const observer = new IntersectionObserver((entries) => {
          visible = entries.some((entry) => entry.isIntersecting);
          run();
        });
        observer.observe(element);
        const sizes = new ResizeObserver(() => scene.resize());
        sizes.observe(target);
        // The egg follows the pointer only while the pointer is on it, and turns back when it leaves.
        const move = (event: PointerEvent) => {
          const box = element.getBoundingClientRect();
          scene.setPointer(((event.clientX - box.left) / box.width) * 2 - 1, ((event.clientY - box.top) / box.height) * 2 - 1);
        };
        const leave = () => scene.setPointer(0, 0);
        element.addEventListener("pointermove", move, { passive: true });
        element.addEventListener("pointerleave", leave);
        element.addEventListener("pointercancel", leave);
        document.addEventListener("visibilitychange", run);
        cleanups.push(() => {
          observer.disconnect();
          sizes.disconnect();
          element.removeEventListener("pointermove", move);
          element.removeEventListener("pointerleave", leave);
          element.removeEventListener("pointercancel", leave);
          document.removeEventListener("visibilitychange", run);
        });
        run();
      } catch {
        flat();
      }
    }

    // three.js is large. It must not compete with the first paint, so it is requested once the fonts
    // are ready and the browser is idle.
    let cancelWait = () => {};
    void document.fonts.ready.then(() => {
      if (gone) return;
      if (typeof requestIdleCallback === "function") {
        const handle = requestIdleCallback(() => void load(), { timeout: 600 });
        cancelWait = () => cancelIdleCallback(handle);
      } else {
        const handle = setTimeout(() => void load(), 200);
        cancelWait = () => clearTimeout(handle);
      }
    });

    return () => {
      gone = true;
      cancelWait();
      for (const cleanup of cleanups.splice(0)) cleanup();
    };
  }, []);

  return (
    <div ref={host} aria-hidden="true" data-mode={mode} className="eg-egg">
      <EggMark className="eg-egg-flat" />
      <canvas ref={canvas} className="eg-egg-canvas" />
    </div>
  );
}
