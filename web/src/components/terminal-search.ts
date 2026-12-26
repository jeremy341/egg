/** Search over the terminal's screen and scrollback, using only what xterm already exposes. */

type Cell = { getChars(): string; getWidth(): number };
type Line = { isWrapped: boolean; length: number; getCell(x: number): Cell | undefined };
export type SearchBuffer = { length: number; getLine(y: number): Line | undefined };

/** Where a match starts, and how many cells it covers (it may run on to later rows). */
export type Match = { row: number; col: number; length: number };

/** Most matches collected, so one common letter in a long scrollback stays cheap. */
export const MAX_MATCHES = 1000;

/** Case-insensitive plain-text matches, oldest first. A line the terminal wrapped is searched as one line. */
export function findMatches(buffer: SearchBuffer, cols: number, query: string): Match[] {
  const needle = query.toLowerCase();
  const matches: Match[] = [];
  if (!needle) return matches;

  let text = "";
  // For each character of `text`: the cell it sits in, counted from the first row of the logical line.
  let cells: number[] = [];
  let firstRow = 0;

  const flush = () => {
    for (let at = text.indexOf(needle); at >= 0 && matches.length < MAX_MATCHES; at = text.indexOf(needle, at + needle.length)) {
      const start = cells[at];
      const last = cells[at + needle.length - 1];
      matches.push({ row: firstRow + Math.floor(start / cols), col: start % cols, length: last - start + 1 });
    }
    text = "";
    cells = [];
  };

  for (let y = 0; y < buffer.length; y++) {
    const line = buffer.getLine(y);
    if (!line) continue;
    if (!line.isWrapped) {
      flush();
      firstRow = y;
    }
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x);
      // A wide character takes two cells; the second is empty and has no width.
      if (!cell || cell.getWidth() === 0) continue;
      for (const unit of (cell.getChars() || " ").toLowerCase().split("")) {
        text += unit;
        cells.push((y - firstRow) * cols + x);
      }
    }
  }
  flush();
  return matches;
}
