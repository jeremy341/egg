"use client";

import { useState } from "react";
import { HOME_FACTS, numberWord } from "./home-facts";
import { ShellEgg } from "./shell-egg";

/**
 * The releases production keeps, one egg each. Press a button under an egg and that release goes live,
 * with no rebuild: the same thing a rollback does on the container (it switches to a release that is
 * already there). The hashes match the production rows of the product window above.
 *
 * Everything is made up and local to the browser. The eggs are page art: the markings come from the hash,
 * and the app itself does not draw eggs.
 */

const RELEASES: { hash: string; message: string; age: string }[] = [
  { hash: "7c2f9ab", message: "Fix timezone offset in weekly summary", age: "2h ago" },
  { hash: "5e1b803", message: "Cache the leaderboard query", age: "1d ago" },
  { hash: "2a94d7c", message: "Bump dependencies", age: "2d ago" },
  { hash: "c03f6e1", message: "Add the CSV export button", age: "3d ago" },
  { hash: "91d8a42", message: "Move the settings page", age: "5d ago" },
];

/** The count the page states in words must be the count of eggs it draws. */
const KEPT = HOME_FACTS.releasesKept;

export function ReleaseClutch() {
  const [live, setLive] = useState(0);
  const releases = RELEASES.slice(0, KEPT);
  const now = releases[live];

  return (
    <div className="eg-clutch">
      <ul className="eg-clutch-row" aria-label={`The last ${numberWord(KEPT)} production releases, newest first`}>
        {releases.map((r, i) => {
          const isLive = i === live;
          return (
            <li key={r.hash} className="eg-clutch-item" data-live={isLive ? "" : undefined}>
              <div className="eg-clutch-egg">
                <ShellEgg hash={r.hash} clipId={`shell-${r.hash}`} className="eg-clutch-svg" />
                <span aria-hidden="true" className="eg-clutch-shadow" />
              </div>
              <p className="eg-clutch-hash">{r.hash}</p>
              <p className="eg-clutch-age">{r.age}</p>
              {isLive ? (
                <p className="eg-clutch-live">
                  <span aria-hidden="true" className="eg-live-mark" />
                  Live
                </p>
              ) : (
                <button
                  type="button"
                  className="eg-clutch-btn"
                  onClick={() => setLive(i)}
                  aria-label={`${i > live ? "Roll back" : "Roll forward"} to ${r.hash}: ${r.message}`}
                >
                  {i > live ? "Roll back" : "Roll forward"}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <p className="eg-clutch-note" role="status" aria-live="polite">
        {live === 0 ? (
          <>
            <b>{now.hash}</b> is live. {now.message}.
          </>
        ) : (
          <>
            Switched to <b>{now.hash}</b>. {now.message}. Nothing was rebuilt.
          </>
        )}
      </p>
      <p className="eg-caption">Sample data. Try it.</p>
    </div>
  );
}
