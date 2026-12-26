import type { Metadata } from "next";
import { FolderSimpleIcon, GearSixIcon, KeyIcon, LinkSimpleIcon } from "@phosphor-icons/react/dist/ssr";
import { HOME_FACTS, TOKEN_SCOPES, numberWord } from "@/components/marketing/home-facts";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { REPO_URL } from "@/lib/site";
import { ExternalLink, H3, InternalLink, C, List, P, PageHeader, Table } from "@/app/(docs)/docs/_components/prose";
import { SECURITY_FACTS } from "./_components/facts";
import { SecBar, SecSidebar } from "./_components/sec-nav";
import { Cards, InfoCard, ShortGrid, SecSection, SwitchCard, type Brief } from "./_components/sec-parts";

export const metadata: Metadata = {
  title: "Security",
  description:
    "What Egg can and cannot touch on your Nest container, how it protects your keys, your account and your browser, the limits it enforces, what it logs, how to report a vulnerability and how to remove it.",
};

const { reauthMinutes, terminalIdleMinutes, terminalMaxMinutes, shortLivedDays } = HOME_FACTS;
const F = SECURITY_FACTS;

/** The private advisory form on the repository, and the maintainer's GitHub profile, both built from REPO_URL. */
const ADVISORY_URL = `${REPO_URL}/security/advisories/new`;
const MAINTAINER_URL = REPO_URL.split("/").slice(0, 4).join("/");

/** The sections in page order. `group` gathers neighbours under one name in the list beside the page. */
const SECTIONS = [
  { id: "short", title: "The short version" },
  { id: "touch", title: "What Egg can touch", group: "On your container" },
  { id: "switches", title: "The three switches", group: "On your container" },
  { id: "secrets", title: "Keys and secrets", group: "Secrets and sign-in" },
  { id: "accounts", title: "Accounts and sign-in", group: "Secrets and sign-in" },
  { id: "browser", title: "Your browser and this site", group: "Secrets and sign-in" },
  { id: "limits", title: "Rate and size limits", group: "Requests from outside" },
  { id: "tokens", title: "Access tokens", group: "Requests from outside" },
  { id: "webhooks", title: "Webhooks", group: "Requests from outside" },
  { id: "domains", title: "Domains", group: "Requests from outside" },
  { id: "builds", title: "Builds", group: "Builds and data" },
  { id: "analytics", title: "Visitor analytics", group: "Builds and data" },
  { id: "logs", title: "What is logged and what is not", group: "Builds and data" },
  { id: "remove", title: "Disconnect a server, remove Egg", group: "Leaving and reporting" },
  { id: "gaps", title: "What is not covered", group: "Leaving and reporting" },
  { id: "report", title: "Report a vulnerability", group: "Leaving and reporting" },
] as const;

type SectionId = (typeof SECTIONS)[number]["id"];

const title = (id: SectionId) => SECTIONS.find((s) => s.id === id)!.title;

/** The props every section shares: its id, its number in the page order, its group name and its title. */
const sec = (id: SectionId) => {
  const i = SECTIONS.findIndex((s) => s.id === id);
  const s = SECTIONS[i];
  return { id, index: i + 1, total: SECTIONS.length, group: "group" in s ? s.group : undefined, title: s.title };
};

/**
 * The page in eight sentences. Each one is stated again, with its detail, in
 * the section it links to, so nothing is claimed here that is not explained
 * below.
 */
const brief = (id: SectionId, text: string): Brief => ({ text, href: `#${id}`, section: title(id) });

const IN_SHORT: Brief[] = [
  brief("touch", "Egg works in four places on your container and nowhere else."),
  brief(
    "switches",
    "A new container starts with all three switches off: the terminal, file changes and removing leftovers.",
  ),
  brief(
    "secrets",
    "The SSH private key and your environment variables are encrypted before they are stored, with AES-256-GCM.",
  ),
  brief(
    "tokens",
    "An access token reaches only your own projects, servers and domains, and it cannot create another token.",
  ),
  brief("builds", "Your code is built on your own Nest container, under a memory and CPU cap."),
  brief("analytics", "Page analytics are off until you turn them on for a project, and the script sets no cookie."),
  brief("remove", "Removing Egg takes two steps, and your apps keep running."),
  brief("gaps", "The gaps that are known are listed on this page."),
];

export default function SecurityPage() {
  return (
    // .egg-sec only marks the page for the top bar and the floating pill (floating-nav.css). The opaque
    // background covers the marketing layout's hairline grid and pixel canvas, so the page sits on the
    // app's own surface like the signed-in app and the docs.
    <div className="egg-sec relative bg-background text-left">
      <SecBar sections={SECTIONS} />
      <div className="flex min-w-0">
        <SecSidebar sections={SECTIONS} />
        <div className="mx-auto w-full min-w-0 max-w-[900px] px-4 py-6 pb-[calc(96px+env(safe-area-inset-bottom))] lg:px-6 lg:pb-16">
          <PageHeader
            tag="Security"
            title="How Egg protects your container"
            titleId="security-title"
            lead="Egg is an add-on that connects to a Hack Club Nest container you already own. It is an independent project, not part of Nest. This page says what Egg reaches, what it keeps, what it writes down, what it refuses and how to get rid of it. Egg limits what it manages, starts risky features switched off, protects stored credentials, and enforces request checks. Secrets can still be exposed on a compromised host or through deployed code."
          />
          <div className="mt-6">
            <Button size="lg" shape="capsule" render={<a href="#report" />}>
              Report a vulnerability
            </Button>
          </div>
          <Alert tone="note" title="Security is an ongoing effort, not a guarantee." className="mt-6">
            We work to make Egg secure and review reported issues, but we cannot guarantee that it is free of
            vulnerabilities, that every attack will be prevented, or that data will never be lost or exposed. Your
            hosting configuration, dependencies, connected services, credentials, and the code you deploy affect the
            risk. Keep backups, install updates, and enable only the access your projects need. The controls described
            here are a technical account of the code, not a security certification.
          </Alert>

          <div className="mt-16 max-sm:mt-12">
            <SecSection {...sec("short")}>
              <ShortGrid items={IN_SHORT} />
            </SecSection>

            <SecSection
              {...sec("touch")}
              lede="Egg reaches your container over SSH, as your Nest user, with a key you add yourself. On the container it works in four places and nowhere else."
            >
              <Cards>
                <InfoCard title="The SSH key" icon={<KeyIcon weight="bold" />}>
                  One key for each Nest server you connect. You paste its public half into the SSH Keys page of the Nest
                  dashboard, and you can delete it there at any time.
                </InfoCard>
                <InfoCard title="A folder for each project" icon={<FolderSimpleIcon weight="bold" />}>
                  <C>~/.egg/&lt;project&gt;/</C> holds the releases, an upload area, a <C>shared/</C> folder that
                  deploys never touch, and a marker file named <C>.egg-managed</C>.
                </InfoCard>
                <InfoCard title="One service for each project" icon={<GearSixIcon weight="bold" />}>
                  A systemd service named <C>egg-&lt;project&gt;</C>. A branch preview gets its own service, named{" "}
                  <C>egg-&lt;project&gt;-pv-</C> and eight more characters. Each one carries a <C># egg:managed</C>{" "}
                  comment.
                </InfoCard>
                <InfoCard title="The current link" icon={<LinkSimpleIcon weight="bold" />}>
                  <C>~/.egg/&lt;project&gt;/current</C> is a link to the live release. A deploy points it at the new
                  release and a rollback points it back.
                </InfoCard>
              </Cards>
              <P>
                Egg also reads the container so it can show it to you: which services and folders exist, which ports are
                in use, and how much memory, CPU and disk are used.
              </P>
              <H3 id="touch-never" title="What it never touches" />
              <P>
                Anything that does not carry one of those markers. A service or folder you made yourself is not
                overwritten, stopped or removed, even if its name starts with <C>egg-</C>. Before a first deploy Egg
                checks the container for apps that are already running and for ports and service names that are already
                taken.
              </P>
            </SecSection>

            <SecSection
              {...sec("switches")}
              lede="A new container starts with all three switches off. When one is off, Egg refuses the request on the server, so it is not only hidden from the page. You change them in Account, under Container permissions."
            >
              <Cards single>
                <SwitchCard name="Terminal" state="Off by default">
                  A shell on your container in the browser, running as root. Anything you type runs for real, so it can
                  stop or change any app on the container, including apps Egg did not deploy. Anyone who can sign in to
                  your Egg account can use it while it is on. It closes after {numberWord(terminalIdleMinutes)} minutes
                  without input, or after {terminalMaxMinutes} minutes in all. Turning the switch off closes any open
                  terminal on that server at once.
                </SwitchCard>
                <SwitchCard name="File changes" state="Off by default">
                  Create, edit, rename, delete and upload files in each project&apos;s <C>shared/</C> folder and nowhere
                  else. The live release in <C>current/</C> is always read only. Treat this like terminal access: a
                  changed file can change the code your app runs the next time it restarts.
                </SwitchCard>
                <SwitchCard name="Removing leftovers" state="Off by default">
                  Stops and removes services whose names start with <C>egg-</C>, and folders inside <C>~/.egg</C> that
                  no project uses any more. It only removes what carries Egg&apos;s marker, and it asks you to confirm
                  each removal.
                </SwitchCard>
              </Cards>
              <P>
                To turn on the terminal or file changes, Egg sends you back to Hack Club to sign in again. The sign-in
                has to be from the last {numberWord(reauthMinutes)} minutes. Turning a switch off never asks. Browsing
                and reading files in a project&apos;s folder works with every switch off, and it is read only. The one
                thing the Files page will not show is a project&apos;s variables files, explained next.
              </P>
            </SecSection>

            <SecSection {...sec("secrets")}>
              <Cards>
                <InfoCard title="The SSH key">
                  Egg makes an ed25519 key for each Nest server you connect, and never reuses it for another server or
                  another person. The private half is encrypted before it is stored, with AES-256-GCM. The encryption
                  key comes from a secret kept in the server&apos;s environment, not in the database, and each stored
                  value is tied to its own record so it cannot be moved to another one. Your browser only ever receives
                  the public half and its fingerprint. You can replace the key at any time; the old one stops working
                  once you delete it in the Nest dashboard.
                </InfoCard>
                <InfoCard title="The Nest host key">
                  The first time you connect a server, Egg reaches it, reads the fingerprint of its SSH host key and
                  stops. It shows you that fingerprint and waits. Nothing else is sent to the server, and no deploy,
                  file change or terminal can run, until you check it against the one Nest shows for your server and
                  confirm it. Until then every other request for that server is refused with <C>host_key_unconfirmed</C>
                  . After you confirm, Egg keeps the key. Every connection after that is checked against it. If the key
                  has changed, Egg stops before it sends a key, a variable or a file, and tells you. If you expected the
                  change, disconnect the server and connect it again.
                </InfoCard>
                <InfoCard title="Environment variables">
                  Encrypted the same way as the SSH key, and write-only: the dashboard and the API list their names and
                  never their values. At deploy time Egg decrypts them, gives them to the build on your container and
                  writes them to a file in the <C>env/</C> folder of the project on your container, outside every
                  release folder, with mode 600 (the folder is mode 700), so only your own user can read it. Keeping it
                  out of the release folder matters for static sites, because the release folder is what they serve. On
                  the container that file is plain text, protected by its permissions.
                </InfoCard>
                <InfoCard title="The variables files on the Files page">
                  The Files page and the API refuse to show a project&apos;s variables files: anything in <C>env/</C>,{" "}
                  <C>current.env</C>, and the <C>.env</C> that releases made before the move still hold in{" "}
                  <C>current/</C> or in a release folder. The refusal does not rely on the name alone: the scripts that
                  read and write files follow links first and then refuse that file, so a link placed in <C>shared/</C>{" "}
                  that points at it gets nothing. Someone with a terminal on the container can still read it, which is
                  part of why the terminal is off by default.
                </InfoCard>
                <InfoCard title="Tokens and hooks" wide>
                  Access tokens and deploy hooks are stored as a SHA-256 hash and shown once, when you create them. Egg
                  cannot show them again. Webhook secrets are stored encrypted and shown once.
                </InfoCard>
              </Cards>
            </SecSection>

            <SecSection
              {...sec("accounts")}
              lede="You sign in with Hack Club. Egg asks for your name, email and Hack Club ID, and keeps those (plus a Slack ID when Hack Club sends one). It never sees your Hack Club password."
            >
              <List>
                <li>
                  A session is a random value in a cookie that scripts on the page cannot read, that is sent only over
                  https in production, and that browsers hold back from most requests another site starts. Egg stores
                  only a hash of it. By default, a session lasts 30 days, and each new sign-in ends the session it
                  replaces.
                </li>
                <li>
                  Account lists every browser you are signed in on. You can sign one out, or sign out every browser
                  except the one you are using. Doing either closes any open terminal on your account.
                </li>
                <li>
                  In local mode, the recovery key from <C>.env.local</C> is used only to set or reset the local
                  password. Egg stores a salted scrypt hash, and a password change or reset signs out every existing
                  browser and closes open terminals.
                </li>
                <li>
                  When Egg asks you to sign in again to confirm a sensitive change, it has to be the same Hack Club
                  account. A different account is turned away and your session is left as it was.
                </li>
                <li>
                  Deleting your account asks you to type your name. It removes everything under the account, including
                  the activity log. Apps already running on your container are left running.
                </li>
              </List>
            </SecSection>

            <SecSection {...sec("browser")}>
              <Cards>
                <InfoCard title="The return path after sign-in">
                  After you sign in, Egg sends you back to the page you came from, but only if that is a page on Egg. A
                  path that a browser could read as another site is replaced with your Account page. That includes paths
                  that start with a double slash, or that hide a backslash, a tab or a line break, which browsers
                  quietly turn into a different address. A crafted link cannot use the sign-in to land you on a
                  look-alike page.
                </InfoCard>
                <InfoCard title="Changes from other sites">
                  Egg refuses a request that changes something when your browser says it came from another site. It
                  checks the <C>Origin</C> header and, when that is missing, the browser&apos;s own{" "}
                  <C>Sec-Fetch-Site</C> header. Tools such as curl and webhook senders send neither, and are not
                  affected.
                </InfoCard>
                <InfoCard title="Security headers" wide>
                  <p>Every page and every API route is sent with these.</p>
                  <List>
                    <li>
                      No other site can put Egg in a frame (<C>frame-ancestors &apos;none&apos;</C> and{" "}
                      <C>X-Frame-Options: DENY</C>), which stops click-jacking.
                    </li>
                    <li>
                      A content policy limits where scripts, styles, fonts and connections may load from to Egg itself,
                      allows no plug-ins, and lets forms submit only to Egg. Images may come from any https address.
                    </li>
                    <li>
                      Browsers may not guess a file&apos;s type (<C>nosniff</C>), and other sites are told only that you
                      came from Egg, not which page.
                    </li>
                    <li>The camera, microphone, location and payment features are switched off for the page.</li>
                    <li>In production, browsers use https only for two years (HSTS).</li>
                  </List>
                </InfoCard>
              </Cards>
            </SecSection>

            <SecSection
              {...sec("limits")}
              lede="Egg counts requests and turns away the ones over these limits with a message that says how long to wait. Sign-in and access tokens are counted by network address, because the caller has no account yet. The rest are counted for each account. When sign-in is over its limit, the sign-in page says so and asks you to wait a minute."
            >
              <Table
                caption="Rate limits"
                head={["What", "Limit"]}
                rows={[
                  [
                    "Sign-in requests (start, return from Hack Club, confirm)",
                    `${F.signInPerMinute} a minute for each address`,
                  ],
                  ["Access tokens that are not valid", `${F.badTokenPerMinute} a minute for each address`],
                  ["Terminal input", `${F.terminalInputPerMinute} a minute`],
                  ["File changes", `${F.fileChangesPerMinute} a minute`],
                  ["Listing, reading and downloading files", `${F.fileReadsPerMinute} a minute`],
                  ["Removing leftovers", `${F.leftoverRemovalsPerMinute} a minute`],
                  ["Terminals open at once", `${F.terminalsPerAccount} for each account`],
                ]}
              />
              <P>
                The token limit is checked before a token is looked up, so guessing tokens cannot be used to wear down
                the database. Only tokens that turn out to be wrong count towards it.
              </P>
              <H3 id="limits-address" title="Where the address comes from" />
              <P>
                The setting <C>TRUST_PROXY</C> is off by default. While it is off, Egg ignores the{" "}
                <C>X-Forwarded-For</C> and <C>X-Real-IP</C> headers, because anyone can send them, and the limits by
                address do not apply, since a request then has no address Egg can trust. Whoever runs Egg sets it to{" "}
                <C>1</C> only when every request comes through a reverse proxy they run. Egg then takes the last entry
                of <C>X-Forwarded-For</C>, the one that proxy added itself, and not the first, which the sender could
                have written.
              </P>
              <H3 id="limits-size" title="Size limits" />
              <P>
                Egg reads a request body only up to a limit, and counts the bytes as they arrive. A sender that lies
                about the size, or sends no size at all, is cut off at the limit. A request over its limit gets a 413
                answer.
              </P>
              <Table
                caption="Size limits"
                head={["Request", "Largest body"]}
                rows={[
                  ["Deploy hook", `${F.deployHookBodyKb} KB`],
                  ["Most requests made with an access token", `${F.apiBodyKb} KB`],
                  ["JSON requests from a signed-in browser", `${F.dashboardBodyKb} KB`],
                  ["Analytics collector", `${F.analyticsCollectBodyBytes.toLocaleString("en-US")} bytes`],
                  ["MCP endpoint", `${F.mcpBodyKb} KB`],
                  ["GitHub delivery", `${F.githubBodyMb} MB`],
                  ["File upload", `${F.uploadMb} MB`],
                ]}
              />
              <P>
                File uploads keep their own, larger limit, because they carry file contents. A few routes have smaller
                limits of their own, such as terminal input.
              </P>
            </SecSection>

            <SecSection
              {...sec("tokens")}
              lede={
                <>
                  An access token lets a script or an AI agent use the API and the MCP endpoint. Each token has a name,
                  a list of permissions called scopes (there are {TOKEN_SCOPES.length}) and an expiry of 7, 30, 90 or
                  365 days. Revoking a token or letting it expire takes effect on the very next request, and revoking
                  one also closes any terminal that token opened.
                </>
              }
            >
              <List>
                <li>
                  A token with the terminal scope (<C>terminal:use</C>) or the file write scope (<C>files:write</C>)
                  expires in {shortLivedDays} days at most. Egg enforces this when you create the token and when you
                  edit it.
                </li>
                <li>
                  Those scopes only work while the matching switch is on for that server. Turn it off and the token
                  stops working there, whatever it holds.
                </li>
                <li>
                  Environment variables can be listed by name with <C>env:read</C>, never by value.
                </li>
                <li>
                  A token is only read from the <C>Authorization</C> header. The API and the MCP endpoint ignore
                  cookies, so a signed-in browser cannot act through them. A wrong, expired or revoked token gets the
                  same answer.
                </li>
                <li>
                  A token reaches only your own projects, servers and domains. Another person&apos;s id is answered as
                  not found.
                </li>
              </List>
              <H3 id="tokens-cannot" title="What a token cannot do" />
              <P>
                Remove leftovers, change the container permissions, or manage your account, your sessions or your
                tokens. A token cannot create another token. Those stay with a signed-in browser on purpose.
              </P>
            </SecSection>

            <SecSection {...sec("webhooks")}>
              <H3 id="webhooks-github" title="From GitHub to Egg" />
              <P>The GitHub endpoint is public, so the only thing that lets a request in is a valid signature.</P>
              <P>
                During an active maintenance window, Egg refuses all GitHub App events with 503 before recording them as
                handled. This also pauses pull-request preview removal and integration updates. GitHub does not
                automatically retry failed deliveries. Egg does not keep a deferred-event queue: each project a
                refused push would have deployed gets a failed deployment to redeploy, and other events must be
                redelivered after the window.
              </P>
              <List>
                <li>
                  Egg checks the HMAC-SHA256 signature over the exact bytes it received, with a comparison that takes
                  the same time whether it matches or not. A missing or wrong signature is refused and nothing runs.
                </li>
                <li>
                  GitHub signs the body, but not the <C>x-github-event</C> header. Egg accepts only supported event
                  names with event-specific fields and hashes both the event name and body for replay prevention. A
                  correctly labeled request is refused if it arrives again, even after a restart or with a different
                  delivery id. The digest is kept {F.deliveryDigestRetention}; if handling a delivery fails, it is
                  removed so GitHub&apos;s retry goes through. Because the event header is unsigned, a signed body that
                  also matches another supported event&apos;s shape could still be interpreted under that label; the
                  action and field checks reduce this ambiguity but cannot cryptographically remove it.
                </li>
                <li>
                  The database itself refuses a second active deploy of the same commit on the same branch from GitHub,
                  a second active deploy started by a deploy hook for the same project, and a second live job for one
                  deployment. Two deliveries that arrive at the same moment, or on two server processes, cannot both
                  start one. The second one is dropped, and a deploy hook answers 409.
                </li>
                <li>
                  The body is read up to {F.githubBodyMb} MB and no further, and a request without a length or with a
                  bad signature is refused before its body is read. A branch name or commit hash from a push is checked
                  before it reaches git, so a branch name that starts with a dash is refused instead of being read as a
                  git option.
                </li>
              </List>
              <H3 id="webhooks-hooks" title="Deploy hooks" />
              <P>
                A deploy hook is a secret URL. The secret is 192 bits long, and Egg keeps only its hash, so there is
                nothing in the database to copy. The request body is limited to {F.deployHookBodyKb} KB and may only
                name a branch.
              </P>
              <H3 id="webhooks-egg" title="From Egg to you" />
              <P>
                Egg can send a message to an address you choose when a deployment starts, succeeds or fails. Every
                request is signed so your receiver can tell it came from Egg and was not changed on the way.
              </P>
              <List>
                <li>
                  The <C>X-Egg-Signature</C> header carries a timestamp and an HMAC-SHA256 of the timestamp and the
                  body, made with that webhook&apos;s secret. Your receiver should also refuse a timestamp more than
                  five minutes old.
                </li>
                <li>
                  The address must be https on the standard port, with a domain name rather than an IP address, and no
                  user name or password in it.
                </li>
                <li>
                  When Egg sends, it looks the name up and refuses if any answer is a private, loopback, link-local or
                  cloud metadata address. It then connects to the address it checked, so the name cannot be switched
                  afterwards.
                </li>
                <li>
                  Redirects are never followed. A request that takes longer than 5 seconds is dropped. Egg reads at most
                  4 KB of the answer and throws it away. Only a short error code is kept.
                </li>
              </List>
              <P>
                The check that asks whether your domain&apos;s app answers uses the same address rules and does not
                follow redirects either. Alerts only go to Discord and Slack addresses. Those are stored encrypted, and
                redirects are not followed.
              </P>
            </SecSection>

            <SecSection
              {...sec("domains")}
              lede="Nest routes the traffic for a domain, not Egg. What Egg decides is which domains it will record for your project and show as Active."
            >
              <List>
                <li>
                  A name on Nest&apos;s list of reserved names, such as <C>admin</C> or <C>api</C>, is refused, with a
                  few more Egg adds for itself. That holds as a name on its own and as the name under{" "}
                  <C>hackclub.app</C>, <C>hackclub.com</C> and <C>hackclub.dev</C>.
                </li>
                <li>
                  Under <C>hackclub.app</C> you can only use your own Nest name, <C>&lt;your-name&gt;.hackclub.app</C>,
                  and names under it.
                </li>
                <li>
                  A custom domain has to be a public domain name. An IP address, <C>localhost</C> and internal names
                  such as <C>.local</C> are refused.
                </li>
                <li>
                  A custom domain stays Pending until Egg finds the DNS record Nest checks for: a TXT record{" "}
                  <C>domain-verification=&lt;your-name&gt;</C>, or a CNAME to <C>&lt;your-name&gt;.hackclub.app</C>.
                  Your own Nest name, and a subdomain of a domain you have already verified on the same server, are
                  Active at once. If the record of a verified domain goes missing, it is marked Invalid and is not
                  deleted.
                </li>
              </List>
            </SecSection>

            <SecSection
              {...sec("builds")}
              lede="Your code is built on your own Nest container, in a new release folder, under a memory and CPU cap. Egg's server only clones the repository and sends the source."
            >
              <List>
                <li>
                  Egg clones your repository on its own server, packs the source and uploads it over SSH. Nothing is
                  installed or built on Egg&apos;s server. The GitHub token is used for the clone and is never sent to
                  your container.
                </li>
                <li>
                  Before anything is uploaded, Egg checks your container for Node.js, the package manager, Python,{" "}
                  <C>systemd-run</C>, <C>timeout</C> and {F.buildMinFreeDiskMb} MB of free disk. If one is missing, you
                  get one line that says what to fix, and nothing is uploaded.
                </li>
                <li>
                  The build runs under a cap that the kernel enforces. Memory is {F.buildMemoryMb} MB by default, set
                  for each server, a project with a build step gets at least {F.buildStepFloorMb} MB while it builds if
                  the container has room for it, and it is never more than the container&apos;s memory minus{" "}
                  {F.buildReserveMb} MB, which stays free for your app. Under {F.buildMinCapMb} MB the build does not
                  start. CPU is {F.buildCpuDefault} cores by default, adjustable from {F.buildCpuMin} cores in{" "}
                  {F.buildCpuStep}-core steps up to the connected Nest server&apos;s reported core count. The build runs
                  at a low priority, with no swap, at most {F.buildProcesses} processes and for at most {F.buildMinutes}{" "}
                  minutes. One build runs at a time on a container.
                </li>
                <li>
                  Your app keeps running while the build runs. If the build fails, runs out of memory, times out or is
                  canceled, Egg deletes the new release folder and the running release stays.
                </li>
                <li>
                  Your environment variables reach the build. For the build they are written to a file with mode 600
                  that Egg deletes when the build ends.
                </li>
                <li>
                  A root folder or output folder in your repository that is a link leading outside the repository is
                  refused, so a build cannot be made to upload other files from Egg&apos;s server.
                </li>
                <li>
                  When you import a project from GitHub, Egg checks that the GitHub connection belongs to your account
                  before it uses it, so nobody can use another person&apos;s connection to clone their private
                  repositories.
                </li>
              </List>
            </SecSection>

            <SecSection
              {...sec("analytics")}
              lede="Page analytics are off until you turn them on for a project. They count the visitors of your site, not of Egg. The script you add to your site is built to collect as little as it can."
            >
              <List>
                <li>It sets no cookie.</li>
                <li>
                  Route details default to <C>/</C>; only a site-supplied <C>data-egg-path</C> template is reported. Egg
                  does not send the raw browser path.
                </li>
                <li>
                  Click tracking reads only the name on an element marked with <C>data-egg-track</C>, never its text or
                  accessible label. Exception messages are not collected.
                </li>
                <li>
                  A referrer is stored as its host only, such as <C>news.example.com</C>, never the address or the query
                  string. Campaign values are a separate switch, Campaigns, that is off until you turn it on. It records{" "}
                  <C>utm_source</C>, <C>utm_medium</C> and <C>utm_campaign</C> only when the value is one you listed for
                  the project, spelled exactly (up to {F.utmAllowlistMax} values for each, {F.utmValueChars} characters
                  at most). Any other value is dropped before it is stored, and other parameters are not read.
                </li>
                <li>
                  An IP address is never stored. Egg uses it for a short rate limit held in memory. It also goes, with
                  the browser string, the project and the date, into a one-way hash that counts a day&apos;s visitors.
                  That hash changes every day, so it cannot follow anyone from one day to the next.
                </li>
                <li>
                  Record visitor countries is a separate switch that is off by default. When it is on, the address is
                  also looked up once, in the same request, in a country database that ships with Egg, so it is not sent
                  to another service. Only the two-letter country code is stored. Egg does not store or log the address
                  for this, and keeps no city, region or position.
                </li>
                <li>
                  When the browser sends Do Not Track or Global Privacy Control, the script sends nothing and adds no
                  listener. The collector also drops a request that carries either signal.
                </li>
                <li>
                  Returning visitors are counted only when you turn retention on for the project. The script then keeps
                  a random id in the browser&apos;s local storage, not in a cookie, and removes it when retention is
                  turned off. Egg stores only an HMAC of that id with the project, made with a key that changes every{" "}
                  {F.retentionRotationDays} days. The id itself is never stored. A visitor who returns after the key
                  changes counts as new.
                </li>
                <li>
                  Turning Referrers, Campaigns, Retention or Record visitor countries off deletes what that switch
                  stored for the project. The other switches stop recording, and what they stored stays until the
                  retention period deletes it.
                </li>
                <li>
                  Page views and events are deleted after {F.analyticsKeepDays[0]}, {F.analyticsKeepDays[1]} or{" "}
                  {F.analyticsKeepDays[2]} days, as you choose for each project, and after {F.analyticsKeepDefaultDays}{" "}
                  days until you choose. Live view heartbeats are deleted after an hour. The app runs cleanup
                  independently of the deployment worker. Backups may retain older database contents under their own
                  retention.
                </li>
              </List>
            </SecSection>

            <SecSection
              {...sec("logs")}
              lede="Egg keeps an audit log of what happens on your account. Your Activity page shows your own entries, newest first."
            >
              <H3 id="logs-logged" title="What is logged" />
              <List>
                <li>Project, domain, deploy hook and webhook changes, deploys, redeploys, rollbacks and cancels.</li>
                <li>Environment variables set or removed, by name and target only.</li>
                <li>SSH key replacements, tokens created, edited and revoked, and sign-outs.</li>
                <li>Hack Club sign-ins you made to confirm a sensitive change.</li>
                <li>Changes to the three switches, by switch name.</li>
                <li>
                  A terminal opening and closing, and how long it was open. Files saved, created, renamed or deleted,
                  with their paths. Leftovers removed, by name.
                </li>
              </List>
              <P>An action made with an access token is recorded as made by that token.</P>
              <H3 id="logs-not" title="What is not logged" />
              <P>
                Environment variable values, the SSH private key, token and webhook secrets, session values, file
                contents, and what you type in a terminal. The Activity page also drops any field whose name or value
                looks like a secret before it shows anything.
              </P>
              <H3 id="logs-build" title="Build output" />
              <P>
                Build output, and the error message shown for a failed deploy, are stored with your environment variable
                values masked. A value that runs over several lines, such as a private key, is masked line by line for
                every line of 8 characters or more. The base64 and URL-encoded forms of a value are masked too. A value
                of 2 or 3 characters is masked only where it stands alone, not inside a longer word or number. A value
                of one character is never masked, on purpose, so that a setting such as <C>CI=1</C> stays readable in
                the log. Masking only finds the forms listed here, so a build that prints a secret in some other form
                will show it. At most {F.buildLogLines.toLocaleString("en-US")} lines are kept for one deployment, then
                one line says the rest was cut.
              </P>
              <P>If the log cannot be written, the action still goes through. The log is a record, not a gate.</P>
            </SecSection>

            <SecSection {...sec("remove")}>
              <H3 id="remove-disconnect" title="When you disconnect a server" />
              <P>
                Egg first closes any terminal open on that server, so a root shell cannot outlive its key. Then it
                deletes its copy of the encrypted SSH key and the pinned host key, so Egg cannot connect to the
                container again. It does not connect to the container while doing this, so nothing on the container is
                changed and your apps keep running. Your tokens and your activity log are not tied to a server, so they
                stay.
              </P>
              <P>
                Whether the projects on that server go too is your choice. The confirmation has a box, unchecked, that
                reads &quot;Also delete the projects on this server&quot; with the number of them. Left unchecked, the
                projects stay, with their environment variables, deployments, build logs and domains. Their apps keep
                running, but Egg stops managing them until you connect the same Nest account again. If you check the
                box, the projects are deleted with their environment variables, deployments and build logs, domains,
                usage and page-view numbers, and alert history.
              </P>
              <H3 id="remove-all" title="Remove Egg completely" />
              <P>
                Removing Egg takes two steps. Do the second even if you skip the first, because it is the one that cuts
                off access.
              </P>
              <List ordered>
                <li>
                  In Egg, disconnect the server. Egg cannot connect to the container again. Check the box to also delete
                  its projects, or leave it to keep them.
                </li>
                <li>
                  In the Nest dashboard, delete the key on the SSH Keys page. Egg shows the key&apos;s fingerprint, and
                  the key&apos;s comment is <C>egg:</C> followed by your Nest username. Once it is deleted, nothing can
                  use it, even a copy.
                </li>
              </List>
              <H3 id="remove-stays" title="What stays on the container" />
              <P>
                Your apps keep running. The <C>~/.egg</C> folder, with its releases, <C>shared/</C> files and{" "}
                <C>.env</C> files, and the <C>egg-</C> services also stay, because Egg does not reconnect to clean up.
                To clear them, stop and delete the <C>egg-</C> services and delete <C>~/.egg</C> yourself. Do that after
                you have copied anything in <C>shared/</C> that you want to keep.
              </P>
            </SecSection>

            <SecSection
              {...sec("gaps")}
              lede="The behaviour on this page was checked against the code, and each fix came with a test. These are the gaps that are known."
            >
              <List ordered>
                <li>
                  Egg can only be as sure of a new server as you are. It shows you the fingerprint, but it has no
                  earlier key to compare it with. If you confirm without checking it against the one Nest shows,
                  something sitting between Egg and Nest on that first connection would not be noticed. Every connection
                  after that is checked.
                </li>
                <li>
                  The content policy still allows inline scripts, so a script injected into a page would not be blocked
                  by it. A per-request nonce, which would close this, is not in place. It breaks the app under the
                  current setup: the pages are built ahead of time with <C>cacheComponents</C>, so their start-up
                  scripts exist before any request and cannot carry a nonce. Two ways to fix it are known: turn{" "}
                  <C>cacheComponents</C> off, or move to Next&apos;s experimental subresource-integrity mode. Neither
                  has been chosen. The rules against framing, plug-ins and form hijacking are not affected.
                </li>
                <li>
                  Rate limits and the page-view and event limits of the analytics collector are kept in memory by each
                  server process, so a restart clears them and each process counts on its own. Limits by address work
                  only when <C>TRUST_PROXY</C> is on. With it off, the collector counts every visitor as one address.
                  GitHub replay digests are stored in the database, as described above.
                </li>
                <li>
                  The live view of a build log checks your sign-in when it opens and then keeps running for a few hours,
                  so it can outlast a sign-out.
                </li>
                <li>
                  A build runs as your Nest user, so it can read everything that user can read on your container, and it
                  can reach the internet. The cap limits memory and CPU. It does not limit what the build can reach.
                  Build only code you wrote or trust.
                </li>
                <li>
                  Dependencies are checked by running <C>pnpm audit:prod</C>, which fails on a high or critical finding.
                  A CI workflow runs it on every change, with the typecheck, lint and tests. On Linux a high finding
                  fails the run; on macOS the run reports it without failing.
                </li>
              </List>
            </SecSection>

            <SecSection
              {...sec("report")}
              lede="If you find a way to get past anything on this page, please tell the maintainer privately before telling anyone else."
            >
              <List>
                <li>
                  Open a <ExternalLink href={ADVISORY_URL}>private security advisory</ExternalLink> on the repository.
                  Only the maintainer can see it.
                </li>
                <li>
                  If you cannot use GitHub advisories, contact the maintainer through their{" "}
                  <ExternalLink href={MAINTAINER_URL}>GitHub profile</ExternalLink>.
                </li>
              </List>
              <P>
                Please do not open a public issue for a vulnerability. Say what you found, the steps to repeat it and
                which page or endpoint it is on. Leave real keys, tokens and passwords out of the report.
              </P>
              <P>
                To send a private report from Egg itself, sign in with Hack Club and open the{" "}
                <InternalLink href="/security/report">report form</InternalLink>. Reports need a signed-in account, and
                you can choose to leave out your identity.
              </P>
              <P>
                Instance administrators can open the{" "}
                <InternalLink href="/security/reports">private report inbox</InternalLink>. Access is restricted to the
                exact configured account.
              </P>
            </SecSection>
          </div>
        </div>
      </div>
    </div>
  );
}
