import { SHELL_H, SHELL_PATH, SHELL_W, cellsPath, shellCells } from "./shell";

/** Drawing an egg is cheap, but the same few hashes are drawn on every render, so the paths are kept. */
const drawn = new Map<string, { dark: string; soft: string }>();
function markings(hash: string) {
  let paths = drawn.get(hash);
  if (!paths) {
    const { dark, soft } = shellCells(hash);
    paths = { dark: cellsPath(dark), soft: cellsPath(soft) };
    drawn.set(hash, paths);
  }
  return paths;
}

/**
 * One egg for one release. Its markings are drawn from the commit hash (see shell.ts), so the same hash
 * always gives the same egg. Page art only: the app itself does not draw eggs. The colours come from the
 * --shell-* custom properties in home.css, so an egg looks like an egg on a light or a dark ground.
 *
 * `clipId` must be unique on the page: a clip path is found by id, and two eggs sharing one would clip to
 * whichever the browser meets first.
 */
export function ShellEgg({ hash, clipId, className }: { hash: string; clipId: string; className?: string }) {
  const { dark, soft } = markings(hash);
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox={`0 0 ${SHELL_W} ${SHELL_H}`}
      shapeRendering="geometricPrecision"
      className={className}
    >
      <defs>
        <clipPath id={clipId}>
          <path d={SHELL_PATH} />
        </clipPath>
      </defs>
      {/* The shade is the whole shell; the light is the same shell moved up and left, so a crescent of shade is left on the far side. */}
      <path d={SHELL_PATH} className="eg-shell-shade" />
      <g clipPath={`url(#${clipId})`}>
        <path d={SHELL_PATH} transform="translate(-15 -11)" className="eg-shell-lit" />
        <path d={soft} shapeRendering="crispEdges" className="eg-shell-soft" />
        <path d={dark} shapeRendering="crispEdges" className="eg-shell-dark" />
      </g>
    </svg>
  );
}
