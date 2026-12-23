"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { NestMark } from "@/components/nest-mark";
import "./floating-nav.css";

type Item = { id: string; label: string };

/**
 * The sections the pill links to, for each page that has one. Each id is a section on that page. Pages that
 * are not listed keep their sticky header and render no pill.
 */
const ROUTES: Record<string, readonly Item[]> = {
  "/": [
    { id: "product", label: "Product" },
    { id: "start", label: "Setup" },
    { id: "features", label: "Platform" },
    { id: "self-host", label: "Self-host" },
    { id: "security", label: "Security" },
    { id: "faq", label: "FAQ" },
  ],
  "/security": [
    { id: "short", label: "In short" },
    { id: "touch", label: "What it touches" },
    { id: "secrets", label: "Secrets" },
    { id: "tokens", label: "Tokens" },
    { id: "remove", label: "Remove Egg" },
    { id: "report", label: "Report" },
  ],
};

/** True on the pages whose top bar scrolls away and is replaced by the pill (see site-header.tsx). */
export function hasFloatingNav(pathname: string): boolean {
  return pathname in ROUTES;
}

/** The pill appears once the page has scrolled this far, which is past the top bar. */
const SHOW_AFTER = 360;

/**
 * The floating pill of the homepage and the security page (the pattern Orchard's and Mira's landing pages share). The top bar
 * scrolls away with the page; after SHOW_AFTER px this pill slides in from the top and stays. It holds the
 * mark, the section links with the current section marked as you scroll (an IntersectionObserver band across
 * the middle of the window, no scroll listener for that), and the sign-in action. Below lg the links fold
 * into a menu button.
 *
 * While it is hidden it is `inert`, so it takes no focus and a screen reader does not meet the navigation
 * twice. Only transform and opacity animate (see floating-nav.css), and not under reduced motion.
 * Other public pages keep their sticky header and render nothing here.
 */
export function FloatingNav() {
  const pathname = usePathname();
  const sections = ROUTES[pathname];
  const on = Boolean(sections);
  const [shown, setShown] = useState(false);
  const [active, setActive] = useState("");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!on) return;
    let frame = 0;
    const check = () => {
      frame = 0;
      const next = window.scrollY > SHOW_AFTER;
      setShown(next);
      if (!next) setOpen(false);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(check);
    };
    check();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll);
    };
  }, [on]);

  useEffect(() => {
    if (!sections || typeof IntersectionObserver === "undefined") return;
    const spy = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) setActive(entry.target.id);
          else setActive((current) => (current === entry.target.id ? "" : current));
        }
      },
      { rootMargin: "-45% 0px -50% 0px" },
    );
    for (const s of sections) {
      const el = document.getElementById(s.id);
      if (el) spy.observe(el);
    }
    return () => spy.disconnect();
  }, [sections]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  if (!sections) return null;

  return (
    <div className="fn-wrap" data-shown={shown ? "" : undefined} inert={!shown}>
      <nav aria-label="Sections" className="fn-pill">
        <a href="#top" aria-label="Back to the top" className="fn-brand">
          <NestMark className="size-6" />
          <span className="font-pixel fn-word">Egg</span>
        </a>
        <span aria-hidden="true" className="fn-rule" />
        <div className="fn-links">
          {sections.map((s) => (
            <a
              key={s.id}
              href={`#${s.id}`}
              aria-current={active === s.id ? "location" : undefined}
              className="fn-link"
            >
              {s.label}
            </a>
          ))}
        </div>
        <div className="fn-end">
          <Link href="/login" className="fn-cta">
            Sign in
          </Link>
          <button
            type="button"
            className="fn-menu"
            aria-expanded={open}
            aria-controls="fn-sheet"
            onClick={() => setOpen((v) => !v)}
          >
            <span className="sr-only">{open ? "Close sections" : "Open sections"}</span>
            <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              {open ? <path d="M5 5l10 10M15 5L5 15" /> : <path d="M3.5 6h13M3.5 10h13M3.5 14h13" />}
            </svg>
          </button>
        </div>
        {open && (
          <ul id="fn-sheet" className="fn-sheet">
            {sections.map((s) => (
              <li key={s.id}>
                <a
                  href={`#${s.id}`}
                  aria-current={active === s.id ? "location" : undefined}
                  className="fn-sheet-link"
                  onClick={() => setOpen(false)}
                >
                  {s.label}
                </a>
              </li>
            ))}
          </ul>
        )}
      </nav>
    </div>
  );
}
