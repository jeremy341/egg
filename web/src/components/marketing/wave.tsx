import { cn } from "@/lib/utils";

/**
 * A wave along the edge of a band. The band below (or above, with .eg-wave-top) is the colour the wave is
 * painted in: home.css fills it from `color`, through a mask drawn once as an SVG tile. Two layers, the back
 * one fainter and slower, drift sideways when motion is allowed. Decoration, so hidden from assistive technology.
 */
export function Wave({ className }: { className?: string }) {
  return (
    <div aria-hidden="true" className={cn("eg-wave", className)}>
      <span className="eg-wave-layer eg-wave-back" />
      <span className="eg-wave-layer eg-wave-front" />
    </div>
  );
}
