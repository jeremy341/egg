/**
 * Tour targets inside a closed `<details>`. The browser may still report a size for what is folded
 * away, so "is it hidden" is worked out from the tree. The types are the few DOM members used, so
 * this can be tested without a browser.
 */

export type FoldNode = {
  tagName: string;
  parentElement: FoldNode | null;
  children: ArrayLike<FoldNode>;
  open?: boolean;
};

/** The closed `<details>` that hide an element, innermost first. A summary is not hidden by its own. */
export function foldsAround<T extends FoldNode>(element: T): T[] {
  const folds: T[] = [];
  let node: FoldNode = element;
  while (node.parentElement) {
    const parent: FoldNode = node.parentElement;
    if (parent.tagName === "DETAILS" && !parent.open && node !== summaryOf(parent)) folds.push(parent as T);
    node = parent;
  }
  return folds;
}

/** The line of a `<details>` that stays on screen while it is closed. */
export function summaryOf<T extends FoldNode>(details: T): T | null {
  return (Array.from(details.children).find((child) => child.tagName === "SUMMARY") as T | undefined) ?? null;
}

/**
 * Whether the person can get to an element: it is drawn, or it is folded away inside a section that
 * is drawn (the tour opens the section before pointing at it).
 */
export function reachable<T extends FoldNode>(element: T, drawn: (el: T) => boolean): boolean {
  const outermost = foldsAround(element).at(-1);
  return drawn(outermost ?? element);
}

export function openFolds(element: FoldNode): void {
  for (const details of foldsAround(element)) details.open = true;
}
