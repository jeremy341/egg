/**
 * The hero's wave edge: two gentle sine-like bands along the bottom of the first screen, the near one
 * filled with the colour of the band that follows it so the two read as one shape. Decorative only.
 *
 * Each path is a run of quadratic segments (one Q, then T so every half period mirrors the one
 * before), which gives a smooth sine without hand-placed curves. The viewBox is 2400 wide and every
 * period divides 1200, so shifting the svg by half its own width lands exactly on the same picture:
 * the drift in home.css (.eg-wave svg) loops without a seam. Only transform animates, and only when
 * motion is allowed.
 */
const W = 2400;
const H = 120;

function band(period: number, mid: number, amp: number, startsUp: boolean): string {
  const half = period / 2;
  const peak = mid + (startsUp ? -2 : 2) * amp;
  let d = `M0 ${mid}Q${period / 4} ${peak} ${half} ${mid}`;
  for (let x = period; x <= W; x += half) d += `T${x} ${mid}`;
  return `${d}V${H}H0Z`;
}

const NEAR = band(600, 62, 26, true);
const FAR = band(400, 44, 22, false);

export function Wave({ className }: { className?: string }) {
  return (
    <div aria-hidden="true" className={className ? `eg-wave ${className}` : "eg-wave"}>
      <svg className="eg-wave-far" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" focusable="false">
        <path d={FAR} />
      </svg>
      <svg className="eg-wave-near" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" focusable="false">
        <path d={NEAR} />
      </svg>
    </div>
  );
}
