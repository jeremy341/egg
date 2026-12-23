# Egg launch video: plan

Status: proposal, nothing produced yet. Written 2026-12-19.

## Verdict

Yes, make one, but small and honest: a silent-friendly 30 second film of the real product. Do it after the
homepage and the `/security` page settle, because the video will end on them.

Why it is worth it:
- Egg is a deploy tool. "Push, and it is live" is a thing you can watch happen in 30 seconds. A paragraph
  of text on a homepage cannot do that.
- One file serves four places: the homepage (a loop or a "Watch" button), the GitHub README, a Hack Club
  Slack/Showcase post, and social posts.
- Kelvin's video shows the pattern works for a small independent tool.

Why to keep it small:
- Egg is not an official Hack Club product and has no marketing budget. A 30 second film made from the real
  UI, with light motion graphics, is cheap. A fully rendered 3D film like Kelvin's is not.
- Anything in it must be true on the day it is posted (see "What it may claim").

## What Kelvin's video does (the reference, 28.8 s, 1920x1080, 60 fps)

Read from 16 frames across the file; audio was not analysed.

1. Macro 3D shots of copper traces and the product name on a chip (about 0-5 s). Mood, not information.
2. Real UI beats: a view switcher (Board / Schematic / Gerber / 3D), a typed AI prompt, a confirm card
   ("3 of 3 routed", "Keep 3 routes") (about 5-17 s). This is the part that sells the product.
3. One big proof number ("9.3x faster than KiCad", with the method under it in small type) (about 21 s).
4. "Free and open source", then a logo reveal (about 24-29 s).

What to take from it: lead with mood for 3 seconds at most, spend most of the time on the real interface,
give exactly one proof number, finish on the name. What not to take: its 3D scenes, copper palette, type
or music. Egg uses its own look (the app's Geist, the egg mark, the ink and blue tokens).

## Format

- 16:9, 1920x1080, 30 fps (60 fps only if the screen capture is smooth at 60).
- 28-32 seconds. Works with sound off: every beat has on-screen text. Optional quiet music bed, licensed
  or self-made; never copy a track.
- Also export a 1:1 or 9:16 crop for social and a 1280x720 version for the README.
- Plus a 4 second silent loop of beat 3 for the homepage if a loop is wanted there.

## Storyboard

All UI is the real app running on demo data (see "How to produce it"). Text in quotes is on screen.

| Time | Beat | Picture | On-screen text |
| --- | --- | --- | --- |
| 0-3 s | Cold open | The 3D egg from the homepage hero turns on the soft background. | "Push to GitHub." then "Live on your Nest." |
| 3-8 s | Connect | Sign in with Hack Club, then the connect-server screen: the public SSH key appears, a copy button is pressed, "host key pinned" shows once the connection succeeds. | "Add one key." "Egg connects to the container you already have." |
| 8-14 s | Push | A commit lands on GitHub (a terminal `git push`). The Deployments list gets a new row: amber "Building", logs stream, it turns "Ready". | "Every push builds on your Nest." |
| 14-19 s | Preview | A second branch makes a preview on port 20000 and a PR comment updates. | "Branches get previews." |
| 19-24 s | Break and recover | A deploy whose app does not answer. After the health wait the row shows the old release back. | "A failed deploy puts the old release back." |
| 24-27 s | Rollback | The release rail: click one of the five kept releases, it switches without a rebuild. | "Roll back to any of the last five." |
| 27-30 s | End card | Egg wordmark on the app background. | "Egg" / "Free. Not an official Hack Club product." / the URL |

The "one proof number" slot (Kelvin's 9.3x): use a measured figure only. Candidates that are already facts in
`web/src/components/marketing/home-facts.ts` and are tested against the code: "5 releases kept",
"45 s health wait before it reverts", "5 min between uptime checks". A speed claim ("push to live in N
seconds") goes in only if we measure it on a real deploy first and show the method in small type.

## What it may claim

- Only what the homepage and `/security` already say, and only numbers from `home-facts.ts` or measured.
- "Free" is already on the homepage. The repository is now MIT licensed (`LICENSE`), so "free and open source"
  is allowed once `LICENSE` is on the default branch and the repository is public. Until then say only "Free".
- Keep "not an official Hack Club product" on the end card. Do not use Hack Club's or Orchard's logos,
  and do not imply Hack Club made or endorses Egg.
- No comparison against another product (no "x times faster than ..."), unless measured and documented.
- No real servers, hostnames, keys, tokens, usernames or emails on screen.

## How to produce it

1. Demo data. Run a local Egg with the sample data (`web/src/lib/sample.ts`: `SAMPLE_DEPLOYMENTS`,
   `SAMPLE_LOG`) or a throwaway database. Never record against the real `web/data/` database or a real Nest.
2. Capture. A scripted browser session (Playwright or similar) drives the clicks at fixed timings and
   records at 1920x1080, so the take can be repeated after a UI change. Hide the OS cursor and draw a
   clean one in post, as Kelvin does.
3. Compose. Cuts, the 3D egg, text and transitions in a video editor, or in code (Remotion). The egg already
   exists as three.js in `web/src/components/marketing/hero-egg*.ts*`, which can be rendered frame by frame.
4. Export H.264 MP4 (and WebM for the homepage), under 8 MB for the loop and under 25 MB for the film.
5. Subtitles: ship a `.vtt` file with the on-screen text; add a transcript line under the video on the page.

Tooling check: `ffmpeg` is not installed on this machine (a stale WinGet path is on PATH), and Playwright
and Remotion are not confirmed installed. Installing any of them needs the owner's approval first.

## On the homepage

- Show it as a "Watch the 30 second tour" button under the hero actions, opening a dialog player, not as an
  autoplaying hero background. Autoplay would fight the hero.
- `<video controls preload="none" poster="...">` with captions, a visible pause control, and no autoplay
  with sound. Under reduced motion show the poster only.
- Lazy-load it so it adds nothing to first paint.

## Open decisions (for the owner)

1. Licence: decided, MIT (`LICENSE`). Publish it on the default branch before the video says "open source".
2. Who is in it: voice-over, or text only. Recommended: text only plus an optional quiet music bed.
3. Music: self-made or a track with a clear licence. No unlicensed tracks.
4. Whether to include a measured "push to live in N seconds" number, and who runs that measurement.
5. Budget and tools: install ffmpeg and Playwright (or Remotion) locally, or edit by hand in an editor.

## Checklist before posting

- [ ] Every number on screen is in `home-facts.ts` or has a documented measurement.
- [ ] No real hostnames, keys, tokens, emails or usernames in any frame (scrub frame by frame).
- [ ] Not-official note on the end card.
- [ ] Captions file and transcript line published.
- [ ] Works muted; checked on a phone-size crop.
- [ ] `LICENSE` is on the default branch and the repository is public if "open source" appears.
