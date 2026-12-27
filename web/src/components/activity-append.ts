/**
 * Adds a further page to the rows on screen. `from` is what was on screen when the page was asked
 * for: if the server has since sent a new answer (other filters, a refresh), the late page belongs
 * to the old list and is dropped, cursor included.
 */
export function appendActivityPage<
  P extends { items: { id: string | number }[]; total: number | null; nextCursor: unknown },
>(current: P, from: P, next: P): P {
  if (current !== from) return current;
  const have = new Set(current.items.map((i) => i.id));
  return {
    ...next,
    items: [...current.items, ...next.items.filter((i) => !have.has(i.id))],
    total: next.total ?? current.total,
  };
}
