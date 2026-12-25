/**
 * Shell markings from a commit hash.
 *
 * Birds that nest in crowds, such as guillemots, tell their own egg by its markings: no two are the same.
 * A commit hash does the same job for a release, so on the homepage each release is an egg whose markings
 * are drawn from its hash. The same hash always gives the same egg. It is page art only: the app itself
 * does not draw eggs, and the page does not say it does.
 *
 * The markings sit on a grid of square cells, like the Egg mark (components/egg-mark.tsx), so the drawn
 * eggs and the logo belong together. Pure functions, no DOM: shell.test.ts covers them.
 */

/** The egg's box, in the units of the SVG viewBox. */
export const SHELL_W = 200;
export const SHELL_H = 260;
/** One marking cell. 25 cells across, so a marking on a 230px egg is about 9px: clearly a pixel. */
export const CELL = 8;
const COLS = SHELL_W / CELL;
const ROWS = Math.ceil(SHELL_H / CELL);

/** The outline: a narrow top and a full belly, drawn once and used for the fill, the shade and the clip. */
export const SHELL_PATH = "M100 0C156 0 200 92 200 158C200 219 156 260 100 260C44 260 0 219 0 158C0 92 44 0 100 0Z";

/** The four ways real eggs are marked. The first digit of a commit hash picks one, so 0, 4, 8 and c are scrawled. */
export const MARKINGS = ["scrawled", "speckled", "wreathed", "blotched"] as const;
export type Marking = (typeof MARKINGS)[number];

/** A 32-bit hash of a string (FNV-1a), the seed of the random numbers below. */
export function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Repeatable random numbers from 0 to 1 (mulberry32). */
function randomFrom(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Which way the egg with this hash is marked. Text that does not start like a hash is hashed first. */
export function markingOf(seed: string): Marking {
  const digit = /^[0-9a-f]/i.test(seed) ? parseInt(seed[0], 16) : hash32(seed);
  return MARKINGS[digit % MARKINGS.length];
}

/** The marked cells of one egg: `dark` is the ink, `soft` the fainter marks under it. */
export function shellCells(seed: string): { dark: Set<string>; soft: Set<string> } {
  const random = randomFrom(hash32(seed));
  const dark = new Set<string>();
  const soft = new Set<string>();
  const put = (to: Set<string>, x: number, y: number) => {
    if (x >= 0 && x < COLS && y >= 0 && y < ROWS) to.add(`${x},${y}`);
  };
  const blob = (to: Set<string>, x: number, y: number, size: number) => {
    for (let i = 0; i < size; i++) put(to, x + Math.round((random() - 0.5) * 2.4), y + Math.round((random() - 0.5) * 2.4));
  };

  switch (markingOf(seed)) {
    case "speckled":
      for (let i = 0; i < 92; i++) {
        const y = Math.floor(Math.pow(random(), 1.25) * ROWS);
        put(random() < 0.6 ? dark : soft, Math.floor(random() * COLS), y);
      }
      break;
    case "blotched":
      for (let i = 0; i < 17; i++) blob(soft, Math.floor(random() * COLS), Math.floor(random() * ROWS), 7);
      for (let i = 0; i < 15; i++) blob(dark, Math.floor(random() * COLS), Math.floor(Math.pow(random(), 1.2) * ROWS), 4 + Math.floor(random() * 6));
      break;
    case "scrawled":
      // Each scrawl walks a few cells, turning now and then, like the pen lines on a guillemot's egg.
      for (let i = 0; i < 15; i++) {
        let x = Math.floor(random() * COLS);
        let y = Math.floor(random() * ROWS);
        let dx = random() < 0.5 ? 1 : -1;
        let dy = 0;
        const to = i % 4 === 0 ? soft : dark;
        for (let n = 6 + Math.floor(random() * 9); n > 0; n--) {
          put(to, x, y);
          if (random() < 0.42) [dx, dy] = dx === 0 ? [random() < 0.5 ? 1 : -1, 0] : [0, random() < 0.62 ? 1 : -1];
          x += dx;
          y += dy;
        }
      }
      break;
    case "wreathed": {
      const ring = ROWS * (0.26 + random() * 0.1);
      for (let i = 0; i < 150; i++) {
        const y = Math.round(ring + (random() + random() + random() - 1.5) * 5.2);
        put(random() < 0.62 ? dark : soft, Math.floor(random() * COLS), y);
      }
      for (let i = 0; i < 20; i++) put(soft, Math.floor(random() * COLS), Math.floor(random() * ROWS));
      break;
    }
  }
  for (const cell of dark) soft.delete(cell);
  return { dark, soft };
}

/**
 * One path for a set of cells. Cells next to each other in a row become one bar, which keeps the path short
 * and leaves no seams between them.
 */
export function cellsPath(cells: Iterable<string>): string {
  const rows = new Map<number, number[]>();
  for (const cell of cells) {
    const [x, y] = cell.split(",").map(Number);
    rows.set(y, [...(rows.get(y) ?? []), x]);
  }
  let d = "";
  for (const [y, xs] of [...rows].sort((a, b) => a[0] - b[0])) {
    xs.sort((a, b) => a - b);
    for (let i = 0; i < xs.length; ) {
      let n = 1;
      while (xs[i + n] === xs[i] + n) n++;
      d += `M${xs[i] * CELL} ${y * CELL}h${n * CELL}v${CELL}h-${n * CELL}z`;
      i += n;
    }
  }
  return d;
}

/**
 * A small pixel drawing as cells in the middle of the shell. `rows` is the drawing, one string per row, with
 * a hash sign for a filled cell. It sits a little below the middle, where the egg is widest.
 */
export function glyphCells(rows: readonly string[]): Set<string> {
  const width = Math.max(...rows.map((r) => r.length));
  const left = Math.round((COLS - width) / 2);
  const top = Math.round(ROWS * 0.56 - rows.length / 2);
  const cells = new Set<string>();
  rows.forEach((row, y) => {
    [...row].forEach((c, x) => {
      if (c === "#") cells.add(`${left + x},${top + y}`);
    });
  });
  return cells;
}
