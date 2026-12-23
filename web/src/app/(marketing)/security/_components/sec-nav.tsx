"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { CaretDownIcon, MagnifyingGlassIcon } from "@phosphor-icons/react";
import { CollapsibleNavGroup } from "@/components/collapsible-nav-group";
import { useScrollSpy } from "@/components/motion/use-scroll-spy";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { rowClass, rowCurrent, rowIdle } from "@/app/(docs)/docs/_components/docs-sidebar";

/*
 * The section list of the Security page, in the same pattern as the docs: a search field and a grouped,
 * folding list in a sticky 288px sidebar from 1280px, and below that a bar that names the section you are
 * reading and opens the same list. The rows are the docs' own (rowClass, rowIdle, rowCurrent) and the
 * groups fold with CollapsibleNavGroup. The current section is read as the page scrolls (useScrollSpy).
 *
 * The marketing top bar scrolls away on this page and a floating pill (about 72px from the top) takes
 * over, so everything that sticks sits below it.
 */

export type NavSection = { id: string; title: string; group?: string };

/** Where sticky things stop: below the floating pill. Keep in step with `top-[72px]` below. */
const STICKY_TOP = 72;

type Run = { group: string | undefined; items: NavSection[] };

/** The sections in page order, cut into runs that share a group name (a run with no name is a plain list). */
function runsOf(sections: readonly NavSection[]): Run[] {
  const runs: Run[] = [];
  for (const s of sections) {
    const last = runs[runs.length - 1];
    if (last && last.group === s.group) last.items.push(s);
    else runs.push({ group: s.group, items: [s] });
  }
  return runs;
}

function matches(s: NavSection, q: string): boolean {
  return s.title.toLowerCase().includes(q) || (s.group?.toLowerCase().includes(q) ?? false);
}

/** The id of the section being read. Both lists call this, so the sidebar and the bar always agree. */
function useActiveSection(sections: readonly NavSection[]): string | null {
  return useScrollSpy(
    sections.map((s) => s.id),
    { offset: STICKY_TOP + 48 }
  );
}

function SectionList({
  sections,
  active,
  onNavigate,
}: {
  sections: readonly NavSection[];
  active: string | null;
  onNavigate?: () => void;
}) {
  const [query, setQuery] = useState("");
  const baseId = useId();
  const inputId = `${baseId}-search`;
  const listId = `${baseId}-list`;
  const q = query.trim().toLowerCase();
  const searching = q !== "";
  const shown = useMemo(() => (searching ? sections.filter((s) => matches(s, q)) : sections), [sections, q, searching]);
  const runs = useMemo(() => runsOf(shown), [shown]);
  const currentGroup = sections.find((s) => s.id === active)?.group;

  const row = (s: NavSection) => {
    const current = s.id === active;
    return (
      <li key={s.id}>
        <a
          href={`#${s.id}`}
          aria-current={current ? "location" : undefined}
          onClick={onNavigate}
          className={cn(rowClass, current ? rowCurrent : rowIdle)}
        >
          {s.title}
        </a>
      </li>
    );
  };

  return (
    <div>
      <div className="mt-3">
        <label htmlFor={inputId} className="sr-only">
          Search this page
        </label>
        <div className="relative">
          <MagnifyingGlassIcon
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-subtle-foreground"
          />
          <Input
            id={inputId}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setQuery("");
            }}
            placeholder="Search this page"
            aria-controls={listId}
            autoComplete="off"
            spellCheck={false}
            className="pr-2 pl-8 text-left"
          />
        </div>
      </div>
      <p className="sr-only" aria-live="polite">
        {searching ? `${shown.length} ${shown.length === 1 ? "section" : "sections"}` : ""}
      </p>

      <nav id={listId} aria-label="Sections of this page" className="pb-2">
        {runs.length === 0 ? (
          <p className="mt-3 px-2 text-left text-[14px] leading-5 text-muted-foreground">
            No sections match &ldquo;{query.trim()}&rdquo;.
          </p>
        ) : (
          runs.map((run, i) =>
            run.group ? (
              <CollapsibleNavGroup
                key={run.group}
                label={run.group}
                count={run.items.length}
                locked={searching || run.group === currentGroup}
              >
                <ul className="flex flex-col gap-0.5">{run.items.map(row)}</ul>
              </CollapsibleNavGroup>
            ) : (
              <ul key={`run-${i}`} className="mt-4 flex flex-col gap-0.5">
                {run.items.map(row)}
              </ul>
            )
          )
        )}
      </nav>
    </div>
  );
}

/** From 1280px: the sticky list beside the page, the docs sidebar's size and surface. */
export function SecSidebar({ sections }: { sections: readonly NavSection[] }) {
  const active = useActiveSection(sections);
  return (
    <aside
      aria-label="Security"
      className="sticky top-[72px] hidden h-[calc(100dvh-72px)] w-[288px] shrink-0 overflow-y-auto border-r bg-background-subtle p-2 min-[1280px]:block"
    >
      <SectionList sections={sections} active={active} />
    </aside>
  );
}

/** Below 1280px: a bar that names the section being read and opens the same list (the docs' section bar). */
export function SecBar({ sections }: { sections: readonly NavSection[] }) {
  const active = useActiveSection(sections);
  const current = sections.find((s) => s.id === active);
  const [open, setOpen] = useState(false);
  // Only a pointer opens with a motion; the keyboard gets it instantly.
  const [animate, setAnimate] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      setOpen(false);
      buttonRef.current?.focus();
    }
    function onPointerDown(e: PointerEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="sticky top-[72px] z-20 border-b bg-background-subtle min-[1280px]:hidden">
      <button
        ref={buttonRef}
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={(e) => {
          setAnimate(e.detail > 0);
          setOpen((v) => !v);
        }}
        className="mx-auto flex h-12 w-full max-w-[900px] items-center gap-3 px-4 text-left -outline-offset-2 hover:bg-[var(--ds-gray-alpha-100)] lg:px-6"
      >
        <span className="shrink-0 text-[13px] text-muted-foreground">On this page</span>
        <span className="min-w-0 flex-1 truncate text-[15px] font-medium">{current ? current.title : "All sections"}</span>
        <CaretDownIcon
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform duration-(--dur-base) ease-snappy",
            open && "rotate-180"
          )}
        />
      </button>

      {open ? (
        <div
          id={panelId}
          className={cn(
            "absolute inset-x-0 top-full max-h-[70dvh] overflow-y-auto overscroll-contain border-b bg-background shadow-menu",
            animate && "transition-[opacity,translate] duration-[180ms] ease-snappy starting:-translate-y-1 starting:opacity-0"
          )}
        >
          <div className="mx-auto max-w-[900px] px-4 py-4 lg:px-6">
            <SectionList sections={sections} active={active} onNavigate={close} />
          </div>
        </div>
      ) : null}
    </div>
  );
}
