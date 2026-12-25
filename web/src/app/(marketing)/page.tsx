import { Suspense } from "react";
import Link from "next/link";
import { connection } from "next/server";
import "@/components/marketing/home.css";
import { DeploymentsView } from "@/components/deployments-view";
import { EggMark } from "@/components/egg-mark";
import { HOME_FACTS, DEPLOY_BOT_SCOPES, MCP_TOOLS_SHOWN, numberWord } from "@/components/marketing/home-facts";
import { PushDemo } from "@/components/marketing/push-demo";
import { ReleaseClutch } from "@/components/marketing/release-clutch";
import { ShellEgg } from "@/components/marketing/shell-egg";
import { Wave } from "@/components/marketing/wave";
import { PixelField } from "@/components/pixel-field";
import { Button } from "@/components/ui/button";
import { REPO_URL } from "@/lib/site";
import { feedRowsToViews, homepageListMode, LIVE_CAPTION } from "@/lib/public-feed";
import { getPublicFeed } from "@/server/public-feed-cache";
import { cn } from "@/lib/utils";

export const metadata = {
  title: { absolute: "Egg: push to GitHub, live on your Nest" },
  description:
    "Egg is an add-on that connects to your Hack Club Nest container. Push to GitHub and it builds and runs your app there, with logs, rollbacks, branch previews and alerts.",
};

const F = HOME_FACTS;
const Five = numberWord(F.releasesKept).replace(/^./, (c) => c.toUpperCase());

/** The position of a block in its row: home.css staggers the scroll reveal (.eg-rv) by it. */
const at = (i: number) => ({ "--i": i }) as React.CSSProperties;
const rise = (delay: string) => ({ "--rise-delay": delay }) as React.CSSProperties;

function SignIn({ className }: { className?: string }) {
  return (
    <Button size="lg" className={cn("eg-btn eg-btn-primary", className)} render={<Link href="/login" />}>
      Sign in with Hack Club
    </Button>
  );
}
function ReadDocs({ className }: { className?: string }) {
  return (
    <Button variant="outline" size="lg" className={cn("eg-btn eg-btn-secondary", className)} render={<Link href="/docs" />}>
      Read the docs
    </Button>
  );
}

/** A section heading: one headline and, when it helps, one short paragraph under it. */
function Head({ id, title, children }: { id: string; title: string; children?: React.ReactNode }) {
  return (
    <div className="eg-head eg-rv">
      <h2 id={id} className="eg-h2">
        {title}
      </h2>
      {children && <p className="eg-lead">{children}</p>}
    </div>
  );
}

/**
 * The first screen: a field of one colour with the pixel grid on it, the headline in two weights (what you
 * do, then what happens), the sentence, the two actions and the not-official note. The field ends in a wave,
 * and the product window rises out of it (home.css pulls the next section up over the hero's lower edge).
 * Only opacity and transform move, and only when motion is allowed.
 */
function Hero() {
  return (
    <section aria-labelledby="hero-title" className="eh">
      <PixelField cell={30} tone="mono" />
      <div className="eg-wrap eh-inner">
        <h1 id="hero-title" className="eh-title">
          <span style={rise("0.05s")} className="hero-rise eh-a">
            Push to GitHub.
          </span>
          <span style={rise("0.17s")} className="hero-rise eh-b">
            Live on your Nest.
          </span>
        </h1>
        <p style={rise("0.32s")} className="hero-rise eh-lead">
          Egg connects to the Nest container you already have and deploys every push to it, with logs, rollbacks and
          previews.
        </p>
        <div style={rise("0.42s")} className="hero-rise eh-actions">
          <SignIn />
          <ReadDocs />
        </div>
        <p style={rise("0.52s")} className="hero-rise eh-note">
          Free and open source. Made by a Hack Club member, and not an official Hack Club product.
        </p>
      </div>
      <Wave />
    </section>
  );
}

/** The product window, partly over the hero. It plays a push by itself once, then waits for the visitor. */
function Product() {
  return (
    <section id="product" aria-label="The Egg dashboard" className="eg-product scroll-mt-15">
      <div className="eg-wrap eg-wrap-wide">
        <PushDemo />
        <p className="eg-caption">Sample data. Nothing here is real and nothing leaves your browser.</p>
      </div>
    </section>
  );
}

/**
 * Real deployments of public projects whose owners chose to show them, when there are enough of them
 * (at least MIN_LIVE_ROWS). With fewer, and if the feed fails, the section is not drawn at all. The feed is
 * read per request from a cache that lives a minute (server/public-feed-cache.ts), so the page itself stays
 * a static shell and never touches the database at build time.
 */
async function LiveFeed() {
  await connection();
  const rows = await getPublicFeed().catch(() => []);
  if (homepageListMode(rows) !== "live") return null;
  return (
    <section aria-labelledby="live-title" className="eg-sec eg-sec-tight">
      <div className="eg-wrap">
        <Head id="live-title" title="Deployed on Egg right now" />
        <div className="eg-rv">
          <DeploymentsView deployments={feedRowsToViews(rows.slice(0, 5))} showProject={false} live />
          <p className="eg-caption">{LIVE_CAPTION}</p>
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

/** How a push travels. The three boxes are the three places a deploy touches. */
function Route() {
  return (
    <figure style={at(2)} className="eg-route eg-rv">
      <ol className="eg-route-list">
        <li className="eg-node">
          <p className="eg-node-name">Your GitHub repository</p>
          <p className="eg-node-text">You push to your production branch.</p>
        </li>
        <li aria-hidden="true" className="eg-wire">
          <span>webhook</span>
        </li>
        <li className="eg-node eg-node-egg">
          <p className="eg-node-name">
            <EggMark decorative className="size-4" />
            Egg
          </p>
          <p className="eg-node-text">Starts the deploy and keeps the logs, the releases and the alerts.</p>
        </li>
        <li aria-hidden="true" className="eg-wire">
          <span>SSH</span>
        </li>
        <li className="eg-node">
          <p className="eg-node-name">Your Nest container</p>
          <p className="eg-node-text">
            Builds and runs your app as a systemd service, and keeps the last {numberWord(F.releasesKept)} releases.
          </p>
        </li>
      </ol>
      <figcaption className="eg-caption">Hack Club sign-in only says who you are. It never touches the container.</figcaption>
    </figure>
  );
}

function Start() {
  return (
    <section id="start" aria-labelledby="start-title" className="eg-sec scroll-mt-15">
      <div className="eg-wrap">
        <Head id="start-title" title="Set it up once, then just push." />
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
            <p style={at(3)} className="eg-after eg-rv">
              After that, every push to your production branch deploys on its own. Node.js, Bun, Python, Go, Rust, Ruby,
              PHP, Java, static sites or your own start command.
            </p>
            <div style={at(4)} className="eg-cta eg-rv">
              <SignIn />
            </div>
          </div>
          <Route />
        </div>
      </div>
    </section>
  );
}

const PREVIEWS: { name: string; port: number; building: boolean; kind: string }[] = [
  { name: "feat/pagination", port: F.previewPortMin, building: true, kind: "Branch" },
  { name: "fix/login-redirect", port: F.previewPortMin + 1, building: false, kind: "Branch" },
  { name: "#14 from feat/csv", port: F.previewPortMin + 2, building: false, kind: "Pull request" },
];

function Releases() {
  return (
    <section id="releases" aria-labelledby="releases-title" className="eg-sec eg-band-tint scroll-mt-15">
      <div className="eg-wrap">
        <Head id="releases-title" title={`${Five} releases stay on your container.`}>
          Production keeps your last {numberWord(F.releasesKept)} releases there. Rolling back switches to one of them,
          so nothing is rebuilt.
        </Head>
        <div style={at(1)} className="eg-rv">
          <ReleaseClutch />
        </div>
        <div className="eg-previews-row">
          <div className="eg-rv">
            <h3 className="eg-h3l">Previews on their own ports</h3>
            <p className="eg-p">
              Any branch that is not production builds a preview on its own port, from {F.previewPortMin}. A pull request
              from the same repository gets one too, with a comment that updates as it finishes.
            </p>
          </div>
          <div style={at(1)} className="eg-rv">
            <ul className="eg-previews" aria-label="Sample previews">
              {PREVIEWS.map((p) => (
                <li key={p.name}>
                  <span aria-hidden="true" className={cn("eg-live-mark", p.building && "eg-live-mark-building")} />
                  <span className="eg-prev-name">
                    <span className="eg-prev-kind">{p.kind}</span>
                    {p.name}
                  </span>
                  <span className="eg-prev-port">:{p.port}</span>
                  <span className="eg-prev-state">{p.building ? "Building" : "Ready"}</span>
                </li>
              ))}
            </ul>
            <p className="eg-caption">Sample data</p>
          </div>
        </div>
      </div>
    </section>
  );
}

const WATCH: { name: string; text: React.ReactNode }[] = [
  {
    name: "A health check before it counts",
    text: (
      <>
        Egg waits up to <b>{F.healthWaitSeconds} seconds</b> for your app to answer on its port. If it never does, the
        previous release is put back.
      </>
    ),
  },
  {
    name: "Logs while it builds and while it runs",
    text: (
      <>
        Build output streams to the page as it happens. Runtime logs come from your app&apos;s systemd service, and you
        can search or download them.
      </>
    ),
  },
  {
    name: "Checks every few minutes",
    text: (
      <>
        Egg checks each app every <b>{F.checkIntervalMinutes} minutes</b>. After{" "}
        <b>{numberWord(F.failedChecksBeforeAlert)} failed checks</b> in a row it tells you in Discord or Slack, if you
        gave the project a webhook.
      </>
    ),
  },
];

function Watching() {
  return (
    <section id="watching" aria-labelledby="watch-title" className="eg-sec">
      <div className="eg-wrap eg-watch">
        <div className="eg-watch-head eg-rv">
          <h2 id="watch-title" className="eg-h2">
            A bad deploy puts the old release back.
          </h2>
          <p className="eg-lead">Egg keeps watching after the build is done.</p>
        </div>
        <ul className="eg-ledger">
          {WATCH.map((w, i) => (
            <li key={w.name} style={at(i)} className="eg-rv">
              <h3 className="eg-h3">{w.name}</h3>
              <p className="eg-p">{w.text}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function Agents() {
  return (
    <section id="agents" aria-labelledby="agents-title" className="eg-sec eg-band-tint scroll-mt-15">
      <div className="eg-wrap eg-pair eg-pair-even">
        <div className="eg-rv">
          <h2 id="agents-title" className="eg-h2">
            Scripts and agents can deploy too.
          </h2>
          <p className="eg-lead">
            Make an access token on the Developer page with only the permissions the job needs. There is an API and an
            MCP endpoint, so a script or an agent can list projects, deploy, read logs and check usage without your
            password.
          </p>
        </div>
        <div style={at(1)} className="eg-rv">
          <div className="eg-token" role="group" aria-label="Example access token, sample data">
            <p className="eg-token-name">deploy-bot</p>
            <p className="eg-token-sub">A token that can deploy and read logs, and nothing else.</p>
            <ul className="eg-chips" aria-label="Permissions">
              {DEPLOY_BOT_SCOPES.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
            <p className="eg-token-sub eg-token-gap">Tools the MCP endpoint offers</p>
            <ul className="eg-chips" aria-label="MCP tools">
              {MCP_TOOLS_SHOWN.map((t) => (
                <li key={t}>{t}</li>
              ))}
            </ul>
          </div>
          <p className="eg-caption">Sample data</p>
        </div>
      </div>
    </section>
  );
}

const OWN: [string, React.ReactNode][] = [
  ["Your apps", "Run on your own Nest container, within its limits."],
  [
    "Builds",
    `Happen on your own container under a memory and CPU cap (${F.buildMemoryMb} MB by default), or in GitHub Actions if you set that up. Never on the machine that runs Egg.`,
  ],
  ["Sign-in", "Hack Club confirms who you are. It has no route to your container."],
  ["Leaving", "Delete the key in your Nest dashboard. Egg's access ends at once, and your apps keep running."],
  ["Cost", "Nest is free and so is Egg."],
  [
    "Source",
    <>
      MIT licensed, on{" "}
      <a href={REPO_URL} target="_blank" rel="noreferrer" className="link font-medium text-foreground">
        GitHub
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
      .
    </>,
  ],
];

/** Who Egg is for and who it is not from, then where each thing lives. */
function Ownership() {
  return (
    <section id="self-host" aria-labelledby="own-title" className="eg-sec scroll-mt-15">
      <div className="eg-wrap">
        <Head id="own-title" title="Egg is an add-on. Your Nest stays yours.">
          Egg is an independent project by a Hack Club member. It is not an official Hack Club product, and the Nest team
          does not run it. It connects over SSH to the container you already own, builds your repo there and runs it,
          then keeps checking on it.
        </Head>
        <dl className="eg-own">
          {OWN.map(([term, text], i) => (
            <div key={term} style={at(i % 2)} className="eg-rv">
              <dt className="eg-h3">{term}</dt>
              <dd className="eg-p">{text}</dd>
            </div>
          ))}
        </dl>
      </div>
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

function Security() {
  return (
    <section id="security" aria-labelledby="security-title" className="eg-sec eg-band-ink scroll-mt-15">
      <Wave className="eg-wave-top" />
      <div className="eg-wrap">
        <Head id="security-title" title="The key can do what you can do.">
          SSH into Nest puts you in a root shell inside your own container, so the key Egg holds has the same reach. We
          say so before you add it.
        </Head>
        <ul className="eg-trust">
          {TRUST.map((t, i) => (
            <li key={t.name} style={at(i)} className="eg-trust-item eg-rv">
              <h3 className="eg-h3">{t.name}</h3>
              <p className="eg-p">{t.text}</p>
              <p className="eg-spec">
                {t.spec.map((s) => (
                  <span key={s}>{s}</span>
                ))}
              </p>
            </li>
          ))}
        </ul>
        <div className="eg-more eg-rv">
          <Button variant="outline" size="lg" className="eg-btn eg-btn-secondary" render={<Link href="/security" />}>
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
    <section id="faq" aria-labelledby="faq-title" className="eg-sec scroll-mt-15">
      <div className="eg-wrap eg-faq-wrap">
        <Head id="faq-title" title="Questions">
          More in the{" "}
          <Link href="/docs" className="link font-medium text-foreground">
            docs
          </Link>
          .
        </Head>
        <div className="eg-faq">
          {FAQ.map(([q, a], i) => (
            <details key={q} style={at(i % 3)} className="eg-rv">
              <summary>
                <span>{q}</span>
                <span aria-hidden="true" className="eg-faq-icon" />
              </summary>
              <p>{a}</p>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}

/** The hashes of the clutch again, as a row of eggs half buried in the end of the page. Decoration only. */
const NEST = ["7c2f9ab", "c03f6e1", "5e1b803", "91d8a42", "2a94d7c", "e90a1c3", "4be71c0"];

/** One block on a field of the hero's colour. It does not repeat the hero. */
function Close() {
  return (
    <section aria-labelledby="close-title" className="eg-close">
      <Wave className="eg-wave-top" />
      <div className="eg-wrap eg-close-in">
        <h2 id="close-title" className="eg-h2 eg-rv">
          Connect your Nest, then push.
        </h2>
        <div style={at(1)} className="eg-close-actions eg-rv">
          <SignIn />
          <ReadDocs />
        </div>
      </div>
      <div aria-hidden="true" className="eg-nest">
        {NEST.map((h) => (
          <ShellEgg key={h} hash={h} clipId={`nest-${h}`} className="eg-nest-egg" />
        ))}
      </div>
      <Wave />
    </section>
  );
}

export default function HomePage() {
  return (
    <div className="egg-home">
      <Hero />
      <Product />
      <Suspense fallback={null}>
        <LiveFeed />
      </Suspense>
      <Start />
      <Releases />
      <Watching />
      <Agents />
      <Ownership />
      <Security />
      <Faq />
      <Close />
    </div>
  );
}
