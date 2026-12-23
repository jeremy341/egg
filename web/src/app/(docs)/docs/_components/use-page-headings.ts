"use client";

import { useEffect, useState, type RefObject } from "react";

/** An article section (`h2`) or subsection (`h3`). */
export type PageHeading = { id: string; title: string; level: 2 | 3 };

type Found = PageHeading & { el: HTMLElement };

function articleBody(from?: Element | null): Element | null {
  // Next retains visited docs pages in the DOM; prefer the current page wrapper.
  const pageBody = from
    ?.closest("[data-docs-page]")
    ?.querySelector("[data-docs-body]");
  if (pageBody) return pageBody;
  const articleBodies = Array.from(document.querySelectorAll("[data-docs-body]"));
  return articleBodies.find((article) => article.getClientRects().length > 0) ?? articleBodies[0] ?? null;
}

function findHeadings(from?: Element | null): Found[] {
  const body = articleBody(from);
  if (!body) return [];
  const nodes = body.querySelectorAll<HTMLElement>("h2[id], h3[id]");
  return Array.from(nodes, (el) => ({
    id: el.id,
    title: (el.textContent ?? "").trim(),
    level: el.tagName === "H3" ? (3 as const) : (2 as const),
    el,
  })).filter((h) => h.title !== "");
}

/** Returns the article's `h2` and `h3` headings in document order. */
export function scanPageHeadings(from?: Element | null): PageHeading[] {
  return findHeadings(from).map(({ id, title, level }) => ({
    id,
    title,
    level,
  }));
}

/** Uses live article headings after mount, with the server list as fallback. */
export function usePageHeadings(
  fallback: PageHeading[],
  key: string,
  rootRef?: RefObject<Element | null>,
): PageHeading[] {
  const [items, setItems] = useState(fallback);
  useEffect(() => {
    const found = scanPageHeadings(rootRef?.current);
    setItems(found.length > 0 ? found : fallback);
    // `fallback` changes with `key`, so the page key is the only dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return items;
}

/** Scroll threshold, 160px from the top; linked headings stop 128px below it. */
export const READING_LINE = 160;

/** Tracks the last heading above the reading line, or the final heading at page bottom. */
export function useActiveHeading(
  headings: PageHeading[],
  rootRef?: RefObject<Element | null>,
): string | null {
  const [active, setActive] = useState<string | null>(null);
  const headingIds = headings.map((heading) => heading.id).join("|");

  useEffect(() => {
    const article = articleBody(rootRef?.current);
    const headingElements = (headingIds ? headingIds.split("|") : [])
      .map((id) =>
        article
          ? article.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`)
          : null,
      )
      .filter((el): el is HTMLElement => el !== null);
    if (headingElements.length === 0) {
      setActive(null);
      return;
    }

    let frameRequestId = 0;
    const updateActiveHeading = () => {
      frameRequestId = 0;
      const documentElement = document.documentElement;
      const atBottom =
        window.scrollY > 0 &&
        window.scrollY + window.innerHeight >= documentElement.scrollHeight - 2;
      let currentHeadingId: string | null = atBottom ? headingElements[headingElements.length - 1].id : null;
      if (!atBottom) {
        for (const heading of headingElements) {
          if (heading.getBoundingClientRect().top <= READING_LINE) currentHeadingId = heading.id;
          else break;
        }
      }
      setActive(currentHeadingId);
    };
    const scheduleHeadingUpdate = () => {
      if (!frameRequestId) frameRequestId = requestAnimationFrame(updateActiveHeading);
    };

    updateActiveHeading();
    window.addEventListener("scroll", scheduleHeadingUpdate, { passive: true });
    window.addEventListener("resize", scheduleHeadingUpdate);
    window.addEventListener("hashchange", scheduleHeadingUpdate);
    return () => {
      if (frameRequestId) cancelAnimationFrame(frameRequestId);
      window.removeEventListener("scroll", scheduleHeadingUpdate);
      window.removeEventListener("resize", scheduleHeadingUpdate);
      window.removeEventListener("hashchange", scheduleHeadingUpdate);
    };
  }, [headingIds, rootRef]);

  return active;
}
