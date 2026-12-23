import { Suspense } from "react";
import Link from "next/link";
import { connection } from "next/server";
import "@/components/marketing/home.css";
import { BuildLogs } from "@/components/build-logs";
import { DeploymentsView } from "@/components/deployments-view";
import { ReleaseRail } from "@/components/marketing/release-rail";
import { TerminalCta } from "@/components/marketing/terminal-cta";
import { HeroEgg } from "@/components/marketing/hero-egg";
import { Wave } from "@/components/marketing/wave";
import { HOME_FACTS, numberWord } from "@/components/marketing/home-facts";
import { Button } from "@/components/ui/button";
import { REPO_URL } from "@/lib/site";
import { feedRowsToViews, homepageListMode, LIVE_CAPTION, SAMPLE_CAPTION } from "@/lib/public-feed";
import { SAMPLE_DEPLOYMENTS, SAMPLE_LOG } from "@/lib/sample";
import { getPublicFeed } from "@/server/public-feed-cache";
import { cn } from "@/lib/utils";

export const metadata = {
  title: { absolute: "Egg: push to GitHub, live on your Nest" },
  description:
    "Egg is an add-on that connects to your Hack Club Nest container. Push to GitHub and it builds and runs your app there, with logs, rollbacks, branch previews and alerts.",
};

const F = HOME_FACTS;

/** The page's two actions, in the app's button radius: ink fill to sign in, outlined to read. Size and colours live in home.css. */
const big = "eg-btn";

/** The position of a block in its row: home.css staggers the scroll reveal (.eg-rv) by it. */
const at = (i: number) => ({ "--i": i }) as React.CSSProperties;
function SignIn({ className }: { className?: string }) {
  return (
    <Button size="lg" className={cn(big, "eg-btn-primary", className)} render={<Link href="/login" />}>
      Sign in with Hack Club
    </Button>
  );
}
function ReadDocs({ className }: { className?: string }) {
  return (
    <Button
      variant="outline"
      size="lg"
      className={cn(big, "eg-btn-secondary", className)}
      render={<Link href="/docs" />}
    >
      Read the docs
    </Button>
  );
}

/** How many deployments the product window shows. The sample list has five; a live feed is cut to the same. */
const WINDOW_ROWS = 5;

/**
 * The first screen: a very large two-line headline, the sentence, the two actions and the not-official
 * note on the left; on the right the 3D egg as the focal object, with two
 * small chips that look like the product (sample data, so hidden from assistive technology); the wave
 * along the bottom edge. It fills about 90% of the screen height, so the product window starts past the
 * fold and a scroll brings it up. Only opacity and transform move (the .hero-rise rule in globals.css,
 * the chips and the wave in home.css), and only when motion is allowed.
 */
function Hero() {
  const rise = (delay: string) => ({ "--rise-delay": delay }) as React.CSSProperties;
  return (
    <section data-no-ripple aria-labelledby="hero-title" className="eh">
      <div className="eg-wrap eh-wrap eh-inner">
        <div className="eh-copy">
          <h1 id="hero-title" style={rise("0.05s")} className="hero-rise eh-title">
            <span className="eh-line">Deploy to</span> <span className="eh-line eh-line-accent">your Nest.</span>
          </h1>
          <p style={rise("0.3s")} className="hero-rise eh-lead">
            Egg connects to the Hack Club Nest container you already have. Push to GitHub and your app builds and
            goes live on it, with logs, rollbacks and previews.
          </p>
          <div style={rise("0.4s")} className="hero-rise eh-actions">
            <SignIn />
            <ReadDocs />
          </div>
          <p style={rise("0.5s")} className="hero-rise eh-note">
            Free. Made by a Hack Club member, and not an official Hack Club product.
          </p>
        </div>
        <div className="eh-art">
          <HeroEgg />
          <div aria-hidden="true" style={rise("0.6s")} className="hero-rise eh-chip eh-chip-1">
            <div className="eh-chip-in">
              <Mark />
              <p className="eh-chip-state">Live on your Nest</p>
              <p className="eh-chip-meta">main · 7c2f9ab</p>
            </div>
          </div>
          <div aria-hidden="true" style={rise("0.75s")} className="hero-rise eh-chip eh-chip-2">
            <div className="eh-chip-in">
              <Mark building />
              <p className="eh-chip-state">Building preview</p>
              <p className="eh-chip-meta">
                feat/pagination · :{F.previewPortMin}
              </p>
            </div>
          </div>
        </div>
      </div>
      <Wave />
    </section>
  );
}

/** A section's heading block: a small label, one headline and, when it helps, one sentence. */
function Head({ id, title, eyebrow, children }: { id: string; title: string; eyebrow?: string; children?: React.ReactNode }) {
  return (
    <div className="eg-head eg-rv">
      {eyebrow && <p className="eg-eyebrow">{eyebrow}</p>}
      <h2 id={id} className="eg-h2">
        {title}
      </h2>
      {children && <p className="eg-lead">{children}</p>}
    </div>
  );
}

/** A small amber square, used only for "this one is live / running". */
function Mark({ building = false }: { building?: boolean }) {
  return <span aria-hidden="true" className={cn("vg-mark", building && "vg-mark-building")} />;
}

/**
 * The real deployments list in a window under the hero: its status filter and its rows work. It reads
 * the feed first (see Deployments) and falls back to the sample list, which is also what the page
 * paints before the feed answers.
 */
function ProductWindow() {
  return (
    <section id="product" aria-label="The Egg deployments list" className="eg-win-sec eg-band-tint scroll-mt-15">
      <div className="eg-wrap">
        <div className="eg-window eg-rv">
          <p className="eg-window-bar">Deployments</p>
          <Suspense fallback={<SampleDeployments />}>
            <Deployments />
          </Suspense>
        </div>
      </div>
    </section>
  );
}

const SETUP: [string, string][] = [
  ["Sign in", "With Hack Club. It confirms who you are and has no route to your container."],
  [
    "Add the key",
    "Egg makes a key for your server. Paste it into the SSH Keys page of your Nest dashboard and press Test connection.",
  ],
  [
    "Import the repo",
    "Install the GitHub app on a repository and pick it. Check the runtime, port and commands Egg detected, then press Deploy.",
  ],
];

/** Four numbers the app enforces, each from HOME_FACTS, which home-facts.test.ts checks against the code. */
function Stats() {
  const items: [string, string][] = [
    [numberWord(F.releasesKept), "production releases kept, so a rollback needs no rebuild"],
    [`${F.healthWaitSeconds} s`, "for the app to answer after a deploy, before it reverts"],
    [`${F.checkIntervalMinutes} min`, "between uptime checks on each project"],
    [`${F.failedChecksBeforeAlert}`, "failed checks in a row before an alert goes out"],
  ];
  return (
    <section aria-label="Deploy numbers" className="eg-figs eg-band-tint">
      <div className="eg-wrap">
        <ul className="eg-figs-grid">
          {items.map(([value, label], i) => (
            <li key={label} style={at(i)} className="eg-fig eg-rv">
              <p className="eg-fig-value">{value}</p>
              <p className="eg-fig-label">{label}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function Start() {
  return (
    <section id="start" aria-labelledby="start-title" className="eg-sec eg-band-app scroll-mt-15">
      <div className="eg-wrap">
        <Head id="start-title" eyebrow="How it works" title="Every push to GitHub goes live on your Nest." />
        <div className="eg-pair">
          <div>
            <ol className="eg-steps">
              {SETUP.map(([title, text], i) => (
                <li key={title} style={at(i)} className="eg-rv">
                  <span aria-hidden="true" className="eg-num">
                    {i + 1}
                  </span>
                  <div>
                    <h3 className="eg-h3">{title}</h3>
                    <p className="eg-p">{text}</p>
                  </div>
                </li>
              ))}
            </ol>
            <p style={at(3)} className="eg-after eg-rv">After that, every push to your production branch deploys on its own.</p>
            <div style={at(4)} className="eg-cta eg-rv">
              <SignIn />
            </div>
          </div>
          <figure style={at(2)} className="eg-visual eg-rv">
            <TerminalCta className="eg-round" />
            <figcaption className="vg-caption">Sample data</figcaption>
          </figure>
        </div>
      </div>
    </section>
  );
}

/** The made-up list. It is the first paint of the product section and the fallback when the feed is short. */
function SampleDeployments() {
  return (
    <>
      <DeploymentsView deployments={SAMPLE_DEPLOYMENTS} showProject={false} demo />
      <p className="vg-caption">{SAMPLE_CAPTION}</p>
    </>
  );
}

/**
 * Real deployments of public projects whose owners chose to show them, when there are enough of them
 * (at least MIN_LIVE_ROWS); the sample list otherwise, and if the feed fails. The feed is read per
 * request from a cache that lives a minute (server/public-feed-cache.ts), so the page itself stays
 * a static shell and never touches the database at build time.
 */
async function Deployments() {
  await connection();
  const rows = await getPublicFeed().catch(() => []);
  if (homepageListMode(rows) === "sample") return <SampleDeployments />;
  return (
    <>
      <DeploymentsView deployments={feedRowsToViews(rows.slice(0, WINDOW_ROWS))} showProject={false} live />
      <p className="vg-caption">{LIVE_CAPTION}</p>
    </>
  );
}

const PREVIEWS: { name: string; port: number; building: boolean; kind: string }[] = [
  { name: "feat/pagination", port: F.previewPortMin, building: true, kind: "Branch" },
  { name: "fix/login-redirect", port: F.previewPortMin + 1, building: false, kind: "Branch" },
  { name: "#14 from feat/csv", port: F.previewPortMin + 2, building: false, kind: "Pull request" },
];

function Features() {
  return (
    <section id="features" aria-labelledby="features-title" className="eg-sec eg-band-surface scroll-mt-15">
      <div className="eg-wrap">
        <Head id="features-title" eyebrow="Platform" title="Rollbacks, previews, no config." />
        <div className="eg-stack">
          <div className="eg-pair eg-rv">
            <div className="eg-copy">
              <h3 className="eg-h3l">Rollbacks</h3>
              <p className="eg-p">
                Production keeps your last {numberWord(F.releasesKept)} releases on the container. Rolling back
                switches to one of them, so nothing is rebuilt.
              </p>
            </div>
            <figure className="eg-visual">
              <div className="vg-panel">
                <ReleaseRail />
              </div>
              <figcaption className="vg-caption">Sample data. Try it.</figcaption>
            </figure>
          </div>
          <div className="eg-pair eg-pair-flip eg-rv">
            <div className="eg-copy">
              <h3 className="eg-h3l">Previews</h3>
              <p className="eg-p">
                Any branch that is not production builds a preview on its own port, from {F.previewPortMin}. A pull
                request from the same repository gets one too, with a comment that updates as it finishes.
              </p>
            </div>
            <figure className="eg-visual">
              <div className="vg-panel">
                <ul className="vg-previews" aria-label="Sample previews">
                  {PREVIEWS.map((p) => (
                    <li key={p.name}>
                      <Mark building={p.building} />
                      <span className="vg-prev-name">
                        <span className="vg-prev-kind">{p.kind}</span>
                        {p.name}
                      </span>
                      <span className="vg-prev-port">:{p.port}</span>
                      <span className="vg-prev-state">{p.building ? "Building" : "Ready"}</span>
                    </li>
                  ))}
                </ul>
              </div>
              <figcaption className="vg-caption">Sample data</figcaption>
            </figure>
          </div>
          <div className="eg-pair eg-rv">
            <div className="eg-copy">
              <h3 className="eg-h3l">No config file</h3>
              <p className="eg-p">
                Egg reads your repo and picks the install, build and start commands. You can write your own for
                anything else.
              </p>
            </div>
            <figure className="eg-visual">
              {/* The longest command is wider than a phone: the list scrolls inside itself. */}
              <div className="vg-panel">
                <p className="vg-panel-head">Start command when you set none</p>
                <dl className="vg-defaults vg-scroll" tabIndex={0} aria-label="Default start commands">
                  {(
                    [
                      ["Node.js", "npm start"],
                      ["Python", "python3 app.py"],
                      ["Static", `Egg static server on ${F.defaultPort}`],
                    ] as const
                  ).map(([runtime, command]) => (
                    <div key={runtime}>
                      <dt>{runtime}</dt>
                      <dd>{command}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            </figure>
          </div>
        </div>
      </div>
    </section>
  );
}

const OWN: { name: string; text: string; spec?: string[] }[] = [
  { name: "Runs on your Nest", text: "Your apps run on your own container, within its limits." },
  {
    name: "Built on your container",
    text: "Your repo is built on your own Nest under a memory and CPU cap, or in GitHub Actions if you set that up. It is not built on the machine that runs Egg.",
    spec: [`${F.buildMemoryMb} MB build cap by default`],
  },
  {
    name: "Sign-in stays separate",
    text: "Signing in with Hack Club confirms who you are. It has no route to your container.",
  },
  {
    name: "Leave any time",
    text: "Delete the key in your Nest dashboard. Egg's access ends at once, and your apps keep running.",
    spec: ["apps keep running"],
  },
];

function YourData() {
  return (
    <section id="self-host" aria-labelledby="data-title" className="eg-sec eg-band-tint scroll-mt-15">
      <div className="eg-wrap">
        <Head id="data-title" eyebrow="Self-host and data" title="Your data stays yours" />
        <div className="eg-cards">
          {OWN.map((o, i) => (
            <div key={o.name} style={at(i % 2)} className="eg-card eg-rv">
              <h3 className="eg-h3">{o.name}</h3>
              <p className="eg-p">{o.text}</p>
              {o.spec && (
                <p className="vg-spec">
                  {o.spec.map((x) => (
                    <span key={x}>{x}</span>
                  ))}
                </p>
              )}
            </div>
          ))}
        </div>
        <section aria-labelledby="source-title" className="eg-source eg-rv">
          <div>
            <h3 id="source-title" className="eg-h3">
              Open source
            </h3>
            <p className="eg-p">The source is on GitHub.</p>
          </div>
          <Button
            variant="outline"
            size="lg"
            className={cn(big, "eg-btn-secondary")}
            render={<a href={REPO_URL} target="_blank" rel="noreferrer" />}
          >
            View the source
            <span className="sr-only"> (opens in a new tab)</span>
          </Button>
        </section>
      </div>
    </section>
  );
}

/** Who Egg is for, and who it is not from: the membership and independence note, and what it costs. */
function HackClub() {
  return (
    <section id="hack-club" aria-labelledby="what-title" className="eg-sec eg-band-app scroll-mt-15">
      <div className="eg-wrap">
        <Head id="what-title" eyebrow="Hack Club" title="What is Egg?">
          Egg is an add-on, not part of Nest. It connects over SSH to the container you already own, builds your repo
          there and runs it, then keeps checking on it. It is for Hack Club members who have a Nest container.
        </Head>
        <div className="eg-cards">
          <div className="eg-card eg-rv">
            <h3 className="eg-h3">An independent project</h3>
            <p className="eg-p">
              Egg is an independent project by a Hack Club member. It is not an official Hack Club product, and the
              Nest team does not run it.
            </p>
          </div>
          <section aria-labelledby="cost-title" style={at(1)} className="eg-card eg-rv">
            <h3 id="cost-title" className="eg-h3">
              Costs nothing
            </h3>
            <p className="eg-p">Nest is free and so is Egg. Your apps run on your own Nest container, within its limits.</p>
          </section>
        </div>
      </div>
    </section>
  );
}

const SAFETY: { stat: string; unit: string; text: React.ReactNode }[] = [
  {
    stat: String(F.healthWaitSeconds),
    unit: "seconds",
    text: (
      <>
        <strong>Health check.</strong> Egg waits up to {F.healthWaitSeconds} seconds for your app to answer on its
        port. If it never does, the previous release is put back.
      </>
    ),
  },
  {
    stat: String(F.checkIntervalMinutes),
    unit: "minutes",
    text: (
      <>
        <strong>Checks.</strong> Egg checks each app every {F.checkIntervalMinutes} minutes.
      </>
    ),
  },
  {
    stat: String(F.failedChecksBeforeAlert),
    unit: "in a row",
    text: (
      <>
        <strong>Alerts.</strong> After {numberWord(F.failedChecksBeforeAlert)} failed checks in a row it tells you in
        Discord or Slack, if you gave the project a webhook.
      </>
    ),
  },
];

function WhenItBreaks() {
  return (
    <section aria-labelledby="fail-title" className="eg-sec eg-sec-edge eg-band-surface">
      <div className="eg-wrap">
        <Head id="fail-title" eyebrow="When it breaks" title="A failed deploy puts the old release back.">
          Build output streams to the page as it happens. Runtime logs come from your app&apos;s systemd service, and
          you can search or download them.
        </Head>
        <figure className="eg-visual eg-visual-wide eg-rv">
          <div className="eg-log">
            <BuildLogs deploymentId="sample" initialLines={SAMPLE_LOG} rawState="error" duration="48s" />
          </div>
          <figcaption className="vg-caption">Sample data</figcaption>
        </figure>
        <ul className="eg-stats">
          {SAFETY.map((s, i) => (
            <li key={s.unit} style={at(i)} className="eg-rv">
              <p className="vg-stat" aria-hidden="true">
                <span className="vg-stat-n">{s.stat}</span>
                <span className="vg-stat-u">{s.unit}</span>
              </p>
              <p className="eg-p">{s.text}</p>
            </li>
          ))}
        </ul>
      </div>
      {/* The soft edge where the dark Security band begins: the wave, in the ink colour. */}
      <Wave className="eg-wave-ink" />
    </section>
  );
}

const TRUST: { name: string; text: string; spec: string[] }[] = [
  {
    name: "One key, only for Egg",
    text: "Each server gets its own ed25519 key, encrypted before it reaches the database. The first connection records Nest's host key, and if it ever changes Egg stops before sending anything.",
    spec: ["ed25519", "host key pinned"],
  },
  {
    name: "Terminal and file changes start off",
    text: `Both are off for every server until you turn them on, and that needs a Hack Club sign-in from the last ${F.reauthMinutes} minutes.`,
    spec: ["terminal off", "file changes off"],
  },
];

function Trust() {
  return (
    <section id="security" aria-labelledby="security-title" className="eg-sec eg-band-ink scroll-mt-15">
      <div className="eg-wrap">
        <Head id="security-title" eyebrow="Security" title="The key can do what you can do.">
          SSH into Nest puts you in a root shell inside your own container, so the key Egg holds has the same reach.
          We say so before you add it.
        </Head>
        <ul className="eg-trust">
          {TRUST.map((t, i) => (
            <li key={t.name} style={at(i)} className="eg-tcard eg-rv">
              <span aria-hidden="true" className="eg-tcard-idx">
                {String(i + 1).padStart(2, "0")}
              </span>
              <h3 className="eg-h3">{t.name}</h3>
              <p className="eg-p">{t.text}</p>
              <p className="vg-spec">
                {t.spec.map((s) => (
                  <span key={s}>{s}</span>
                ))}
              </p>
            </li>
          ))}
        </ul>
        <div className="eg-more eg-rv">
          <Button variant="outline" size="lg" className={cn(big, "eg-btn-secondary")} render={<Link href="/security" />}>
            How Egg protects your container
          </Button>
        </div>
      </div>
    </section>
  );
}

const FAQ: [string, React.ReactNode][] = [
  ["Is it free?", "Yes. Nest is free and so is Egg. Your apps run on your own Nest container, within its limits."],
  [
    "Is Egg part of Nest?",
    "No. Egg is an add-on that connects to a Nest container you already own. It is an independent project by a Hack Club member, not an official Hack Club product, and the Nest team does not run it.",
  ],
  ["Does it work with private repositories?", "Yes. Egg reads whatever repositories you give the GitHub app access to, and only those."],
  [
    "Can I use my own domain?",
    "Yes, with one manual step. Nest maps domains to ports on its own dashboard and has no API for it, so Egg shows you what to enter and checks your DNS.",
  ],
  [
    "Does it run databases?",
    "No. It deploys your app. If you need a database, run one in your Nest container yourself and point the app at it with an environment variable.",
  ],
  [
    "My container already runs apps. Will Egg break them?",
    "It checks first. Services, folders and ports that Egg did not make are yours, and a deploy that would clash with them stops instead of overwriting them.",
  ],
  [
    "Can a script or an AI agent deploy?",
    "Yes. Make an access token on the Developer page with only the permissions the job needs. There is an API and an MCP endpoint, so a script or an agent can list projects, deploy, read logs and check usage without your password.",
  ],
];

/** One native details element per question: it opens and closes with the keyboard and without scripts. */
function Faq() {
  return (
    <section id="faq" aria-labelledby="faq-title" className="eg-sec eg-band-app scroll-mt-15">
      <div className="eg-wrap">
        <Head id="faq-title" eyebrow="FAQ" title="Questions">
          More in the{" "}
          <Link href="/docs" className="link font-medium text-foreground">
            docs
          </Link>
          . The{" "}
          <a href={REPO_URL} target="_blank" rel="noreferrer" className="link font-medium text-foreground">
            source is on GitHub
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
          .
        </Head>
        <div className="vg-faq">
          {FAQ.map(([q, a], i) => (
            <details key={q} style={at(i % 3)} className="eg-rv">
              <summary>
                <span>{q}</span>
                <span aria-hidden="true" className="vg-faq-icon" />
              </summary>
              <p>{a}</p>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}

/** One block, centred, on a surface band. It does not repeat the hero. */
function Close() {
  return (
    <section aria-labelledby="close-title" className="eg-close">
      <div className="eg-wrap">
        <h2 id="close-title" className="eg-h2 eg-rv">
          Connect your Nest, then push.
        </h2>
        <div style={at(1)} className="eg-close-actions eg-rv">
          <SignIn />
          <ReadDocs />
        </div>
      </div>
    </section>
  );
}

export default function HomePage() {
  return (
    <div className="egg-home">
      <Hero />
      <ProductWindow />
      <Stats />
      <Start />
      <Features />
      <YourData />
      <HackClub />
      <WhenItBreaks />
      <Trust />
      <Faq />
      <Close />
    </div>
  );
}
