/**
 * The hero egg as plain data and math, without three.js, so it can be tested and so the page's first
 * paint never waits for the 3D library. The egg is the app's pixel mark (components/egg-mark.tsx: five
 * cells wide, six tall, one cell left empty for the highlight), built here from 29 cubes.
 *
 * Two things pull a cube away from its place: the entrance (it flies in from a scattered position and
 * settles on a spring, bottom row first) and scrolling away from the hero (the egg opens a little and
 * closes again on the way back).
 */

const ROWS = [
  ".XXX.",
  ".XXX.",
  "XXXXX",
  "XXXXX",
  "XXXXX",
  ".XXX.",
];
/** The highlight is a hole in the egg, as in the flat mark. */
const HIGHLIGHT = "1-2";

export type Vec = { x: number; y: number; z: number };
export type Cube = {
  id: string;
  /** Resting centre, in cube units, the middle of the egg at the origin and y pointing up. */
  home: Vec;
  /** Seconds before this cube starts to move. */
  delay: number;
  /** Where it is when fully apart, relative to home, and how far it is turned there. */
  shift: Vec;
  turn: Vec;
};

/** A repeatable number in [-1, 1) from an index: the scatter is the same on every visit. */
function noise(seed: number): number {
  const n = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
  return (n - Math.floor(n)) * 2 - 1;
}

export const CUBES: Cube[] = ROWS.flatMap((row, y) =>
  [...row].flatMap((cell, x): Cube[] => {
    if (cell !== "X" || `${x}-${y}` === HIGHLIGHT) return [];
    const index = y * 5 + x;
    const home = { x: x - 2, y: 2.5 - y, z: 0 };
    return [
      {
        id: `${x}-${y}`,
        home,
        // The bottom row lands first, the top last.
        delay: (5 - y) * 0.07 + x * 0.015,
        shift: {
          x: home.x * 2.2 + noise(index) * 3,
          y: home.y * 1.6 + noise(index + 40) * 3 + 2,
          z: 5 + noise(index + 80) * 4,
        },
        turn: { x: noise(index + 120) * 2.2, y: noise(index + 160) * 2.2, z: noise(index + 200) * 1.2 },
      },
    ];
  }),
);

/** After this many seconds the entrance is over. */
export const ENTRANCE_SECONDS = 2.2;

/** An under-damped spring from 0 to 1: it passes the target once and settles. */
export function spring(seconds: number): number {
  if (seconds <= 0) return 0;
  if (seconds >= 1.6) return 1;
  const decay = 5.2;
  const swing = 8.4;
  return 1 - Math.exp(-decay * seconds) * (Math.cos(swing * seconds) + (decay / swing) * Math.sin(swing * seconds));
}

export type Pose = { position: Vec; rotation: Vec; scale: number };

/**
 * @param entrance seconds since the entrance began; pass ENTRANCE_SECONDS or more to skip it
 * @param spread   0 assembled, 1 fully scrolled away
 */
export function poseOf(cube: Cube, entrance: number, spread: number): Pose {
  const arrived = spring(entrance - cube.delay);
  // Scrolling opens the egg a third as far as the entrance, so it stays readable.
  const open = 1 - arrived + 0.33 * Math.min(1, Math.max(0, spread));
  return {
    position: {
      x: cube.home.x + cube.shift.x * open,
      y: cube.home.y + cube.shift.y * open,
      z: cube.home.z + cube.shift.z * open,
    },
    rotation: { x: cube.turn.x * open, y: cube.turn.y * open, z: cube.turn.z * open },
    // A cube grows out of nothing as it starts to move.
    scale: Math.min(1, Math.max(0, (entrance - cube.delay) / 0.2)),
  };
}

/** The screen's pixel density, at most 2, and lower when a large canvas would pass about 4 million pixels. */
export function pixelRatio(density: number, width: number, height: number): number {
  return Math.min(density || 1, 2, Math.sqrt(4_000_000 / Math.max(1, width * height)));
}

/** True when WebGL is drawn by the processor: the page keeps the flat mark then. */
export function isSoftwareRenderer(name: string): boolean {
  return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
}
