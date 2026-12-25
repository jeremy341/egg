"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRightIcon, ArrowUpRightIcon, CheckCircleIcon, CheckIcon } from "@phosphor-icons/react";
import { api } from "@/components/api";
import { CopyField } from "@/components/copy-field";
import { PageHeader } from "@/components/page-header";
import { DocsLink } from "@/components/settings-ui";
import { StatusIndicator } from "@/components/status-dot";
import { AdvancedSection } from "@/components/ui/advanced-section";
import { Alert } from "@/components/ui/alert";
import { ConfirmDialog } from "@/components/ui/alert-dialog";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ServerView } from "@/server/queries";
import {
  CONNECT_STEPS,
  connectSteps,
  failureKind,
  failureSteps,
  needsHostKeyConfirm,
  type StepState,
} from "@/lib/onboarding-connect";
import { cn } from "@/lib/utils";
import { NEST_BASTION_HOST, NEST_GUIDES_URL, serverAddress } from "@/lib/site";

type TestResponse = {
  result:
    | { ok: true; issues: { level: "error" | "warning"; message: string }[] }
    | { ok: false; error: string; kind: string; hostKey?: string };
  server: ServerView;
};

const NEST_DASHBOARD_URL = "https://dashboard.hackclub.app";

function Step({
  n,
  state,
  children,
}: {
  n: 1 | 2 | 3;
  state: StepState;
  children: React.ReactNode;
}) {
  return (
    <li aria-current={state === "current" ? "step" : undefined} className="flex gap-4">
      <span
        aria-hidden="true"
        className={cn(
          "tabular mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md text-caption",
          state === "current"
            ? "bg-primary text-primary-foreground"
            : "shadow-border-base bg-[var(--ds-gray-100)]",
        )}
      >
        {state === "done" ? <CheckIcon weight="bold" className="size-3.5" /> : n}
      </span>
      <div className="min-w-0 flex-1">
        <h3 className={cn("font-medium tracking-[-0.02em]", state !== "current" && "text-muted-foreground")}>
          {CONNECT_STEPS[n - 1]}
          {state === "done" ? <span className="sr-only"> (done)</span> : null}
        </h3>
        <div className="mt-2">{children}</div>
      </div>
    </li>
  );
}

/** A link to another site, saying that it opens in a new tab. */
function OutsideLink({
  href,
  className,
  onClick,
  children,
}: {
  href: string;
  className?: string;
  onClick?: () => void;
  children: React.ReactNode;
}) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className={className} onClick={onClick}>
      {children}
      <ArrowUpRightIcon aria-hidden="true" className="size-4" />
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}

function Probe({
  label,
  title,
  wrap = false,
  children,
}: {
  label: string;
  /** Full value, shown on hover when the text is cut short. */
  title?: string;
  /** Break a long unbroken value (a fingerprint) onto more lines instead of cutting it. */
  wrap?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap justify-between gap-x-3">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      {/* Phones wrap every value so nothing is cut; from sm up a short value keeps one line.
          With no room beside the label, the value moves under it. */}
      <dd title={title} className={cn("min-w-0 grow basis-24 text-right", wrap ? "break-all" : "break-words sm:truncate")}>
        {children}
      </dd>
    </div>
  );
}

function ServerCard({
  initial,
  hasProjects,
  focusOnMount,
}: {
  initial: ServerView;
  /** The account already has a project, on this server or another. */
  hasProjects: boolean;
  /** This card has just replaced the form that made it, so it takes the focus. */
  focusOnMount: boolean;
}) {
  const router = useRouter();
  const [server, setServer] = useState(initial);
  const [testing, setTesting] = useState(false);
  const [outcome, setOutcome] = useState<TestResponse["result"] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openedDashboard, setOpenedDashboard] = useState(false);
  const [deleteProjects, setDeleteProjects] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const nextRef = useRef<HTMLAnchorElement>(null);
  /** From the page data, not the server state: the test and key routes do not return it. */
  const projectCount = initial.projectCount;

  useEffect(() => {
    if (focusOnMount) headingRef.current?.focus();
  }, [focusOnMount]);

  // A successful test can remove the button that was pressed: then move on to the next action.
  useEffect(() => {
    if (outcome?.ok && document.activeElement === document.body) nextRef.current?.focus();
  }, [outcome]);

  /** With `confirmHostKey`, the owner has checked that fingerprint and agrees to trust it. */
  async function test(confirmHostKey?: string) {
    setTesting(true);
    setError(null);
    setOpenedDashboard(false);
    // While confirming, the fingerprint stays on screen.
    if (!confirmHostKey) setOutcome(null);
    try {
      const res = await api<TestResponse>(`/api/servers/${server.id}/test`, {
        method: "POST",
        body: confirmHostKey ? { confirmHostKey } : undefined,
      });
      setServer(res.server);
      setOutcome(res.result);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not run the test");
    } finally {
      setTesting(false);
    }
  }

  /** Throws on failure, so the confirm dialog stays open and shows the message. */
  async function rotate() {
    const res = await api<{ server: ServerView }>(`/api/servers/${server.id}/rotate-key`, {
      method: "POST",
    });
    setServer(res.server);
    setOutcome(null);
    setError(null);
    setOpenedDashboard(false);
    router.refresh();
  }

  /** Throws on failure, so the confirm dialog stays open and shows the message. */
  async function remove() {
    await api(`/api/servers/${server.id}`, {
      method: "DELETE",
      body: { deleteProjects: projectCount > 0 && deleteProjects },
    });
    router.refresh();
  }

  const connected = server.status === "connected";
  const issues = server.issues;
  const blocked = issues.some((i) => i.level === "error");
  const pendingHostKey =
    outcome && !outcome.ok && outcome.kind === "host-key-unconfirmed" ? (outcome.hostKey ?? null) : null;
  const message =
    error ?? (pendingHostKey ? null : outcome && !outcome.ok ? outcome.error : server.lastError);
  /** The page was reloaded before the fingerprint was confirmed. Not a failure. */
  const awaitingConfirm = needsHostKeyConfirm(message);
  const failure = awaitingConfirm ? null : message;
  const steps = connectSteps({
    failure,
    hostKeyPending: Boolean(pendingHostKey) || awaitingConfirm,
    openedDashboard,
    connectedBefore: Boolean(server.probe),
  });
  const currentStep = steps[1] === "current" ? 2 : 3;
  const address = serverAddress(server);
  const headingId = `server-${server.id}`;
  /** One filled button at a time: this one is it when testing is the next thing to do. */
  const testIsNext = connected ? blocked : currentStep === 3 && !pendingHostKey;

  const testButton = (
    <Button
      data-tour={connected ? undefined : "test-connection"}
      variant={testIsNext ? "default" : "outline"}
      onClick={() => void test(undefined)}
      loading={testing && !pendingHostKey}
      disabled={testing}
      className={cn("px-3", !connected && "max-sm:w-full")}
    >
      {testing && !pendingHostKey ? "Connecting…" : "Test connection"}
    </Button>
  );

  const hostKeyBlock = pendingHostKey ? (
    <div className="space-y-3">
      <p className="font-medium">Confirm host key</p>
      <p className="text-muted-foreground">
        This is the first connection to {address}. The line below is the server&apos;s fingerprint, its ID. Check
        that it matches the one {server.host === NEST_BASTION_HOST ? "Nest shows" : "your server reports"}. If it
        matches, confirm. If it does not, stop here. Egg sends nothing to the server until you confirm.
      </p>
      <p
        data-tour="host-key"
        className="break-all rounded-md bg-[var(--ds-gray-100)] px-3 py-2 font-mono text-[12px]"
      >
        {pendingHostKey}
      </p>
      <Button
        data-tour-allow="host-key"
        onClick={() => void test(pendingHostKey)}
        loading={testing}
        className="px-3 max-sm:w-full"
      >
        {testing ? "Confirming…" : "Confirm host key"}
      </Button>
    </div>
  ) : null;

  const failureBlock = failure ? (
    <div>
      {/* The tour reads this text as the reason, so only the error itself goes inside. */}
      <div data-tour="test-failure">
        <Alert tone="error" role="alert">
          {failure}
        </Alert>
      </div>
      <p className="mt-3 font-medium">What to do</p>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-muted-foreground">
        {failureSteps(failureKind(failure)).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <Link href="/docs/servers#servers-connection" className="touch-target link mt-2 inline-block font-medium">
        Read the connecting guide
      </Link>
    </div>
  ) : null;

  return (
    <section
      aria-labelledby={headingId}
      className="overflow-hidden rounded-lg bg-card shadow-border-small"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 p-5">
        <div className="min-w-0">
          <h2 id={headingId} ref={headingRef} tabIndex={-1} className="truncate text-title-2">
            {address}
          </h2>
          <div className="mt-0.5 text-muted-foreground">
            <StatusIndicator
              className="font-normal tracking-normal"
              tone={connected ? "ready" : server.status === "error" ? "error" : "neutral"}
              label={
                connected
                  ? "Connected"
                  : pendingHostKey || awaitingConfirm
                    ? "Waiting for you to check the fingerprint"
                    : server.status === "error"
                      ? "Could not connect"
                      : "Waiting for the key"
              }
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {connected ? testButton : null}
          <ConfirmDialog
            trigger={
              <Button variant="ghost" className="px-3" onClick={() => setDeleteProjects(false)}>
                Disconnect
              </Button>
            }
            tone="destructive"
            title={`Disconnect ${server.nestUsername}?`}
            description="This closes its terminals and removes our key for it. Your running apps and databases are not touched. Remove the key from the Nest dashboard to end our access."
            confirmLabel="Disconnect"
            pendingLabel="Disconnecting…"
            onConfirm={remove}
          >
            {projectCount > 0 ? (
              <label className="mt-4 flex min-h-11 cursor-pointer items-start gap-3 rounded-lg bg-[var(--ds-gray-100)] px-3 py-2.5">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={deleteProjects}
                  onChange={(e) => setDeleteProjects(e.target.checked)}
                />
                <span className="min-w-0">
                  <span className="block font-medium">
                    {projectCount === 1
                      ? "Also delete the project on this server"
                      : `Also delete the ${projectCount} projects on this server`}
                  </span>
                  <span className="mt-0.5 block text-label text-muted-foreground">
                    {deleteProjects
                      ? "Their deployments and logs are deleted too. Their apps keep running."
                      : "Left unchecked, they are kept, and Egg stops managing them until you reconnect."}
                  </span>
                </span>
              </label>
            ) : null}
          </ConfirmDialog>
        </div>
      </div>

      {!connected ? (
        <div className="border-t px-5 py-4">
          <p className="mb-4 text-label text-muted-foreground">
            You are on step {currentStep} of {CONNECT_STEPS.length}.
          </p>
          <ol className="space-y-5">
            <Step n={1} state={steps[0]}>
              <p className="text-muted-foreground">
                Egg made a key for <code className="font-mono">{server.nestUsername}</code>. Wrong name? Press
                Disconnect and start again.
              </p>
            </Step>
            <Step n={2} state={steps[1]}>
              <div className="space-y-3">
                <p className="text-muted-foreground">
                  Copy this public key. Open the Nest dashboard, go to the SSH Keys page, paste the key and save it.
                  Then come back here.
                </p>
                <div data-tour="public-key">
                  <CopyField label="Public key" value={server.publicKey} />
                </div>
                <OutsideLink
                  href={NEST_DASHBOARD_URL}
                  onClick={() => setOpenedDashboard(true)}
                  className={cn(
                    buttonVariants({ variant: currentStep === 2 && !pendingHostKey ? "default" : "outline" }),
                    "px-3 max-sm:w-full",
                  )}
                >
                  Open the Nest dashboard
                </OutsideLink>
              </div>
            </Step>
            <Step n={3} state={steps[2]}>
              <div className="space-y-3">
                <p className="text-muted-foreground">
                  Egg connects once and checks what your container can run. It changes nothing.
                </p>
                {testButton}
                {awaitingConfirm ? (
                  <Alert tone="warning">
                    One thing left: check the server&apos;s fingerprint. Press Test connection to see it again.
                  </Alert>
                ) : null}
                {hostKeyBlock}
                {failureBlock}
              </div>
            </Step>
          </ol>
        </div>
      ) : (
        <div className="motion-fade space-y-4 border-t px-5 py-4">
          <p className="flex items-center gap-2 font-medium">
            <CheckCircleIcon
              aria-hidden="true"
              weight="fill"
              className="size-5 text-[var(--tone-success-icon)]"
            />
            Reached your container
          </p>
          {issues.length > 0 ? (
            <ul className="space-y-2">
              {issues.map((i) => (
                <li key={i.message}>
                  <Alert tone={i.level === "error" ? "error" : "warning"}>{i.message}</Alert>
                </li>
              ))}
            </ul>
          ) : null}
          {hostKeyBlock}
          {failureBlock}
          <div>
            <p className="mb-2 text-muted-foreground">
              {blocked
                ? "Fix the problem above on your container, then press Test connection."
                : "Setup is done. Pick a Git repository and Egg builds and runs it here."}
            </p>
            <Link
              ref={nextRef}
              href="/new"
              // The long label wraps on a narrow phone with larger text instead of being cut at both ends.
              className={cn(buttonVariants({ variant: blocked ? "outline" : "default" }), "h-auto min-h-8 max-w-full px-3 py-1.5 text-center whitespace-normal max-sm:h-auto max-sm:min-h-10 max-sm:w-full")}
            >
              {hasProjects ? "Next: deploy another project" : "Next: deploy your first project"}
              <ArrowRightIcon aria-hidden="true" className="size-4" />
            </Link>
          </div>
        </div>
      )}

      <p role="status" className="sr-only">
        {outcome?.ok ? "Connected." : pendingHostKey ? "Check the fingerprint, then confirm the host key." : ""}
      </p>

      <div className="border-t px-5 py-4">
        <AdvancedSection summary={connected ? "Connection details and a new key" : "Key fingerprint and a new key"}>
          <dl className="grid grid-cols-[minmax(0,1fr)] gap-x-6 gap-y-2 sm:grid-cols-2">
            {connected && server.probe ? (
              <>
                <Probe label="System" title={server.probe.os}>
                  {server.probe.os}
                </Probe>
                <Probe label="Logged in as">
                  <span className="font-mono text-[13px]">
                    {server.probe.uid === 0 ? "root" : `uid ${server.probe.uid}`}
                  </span>
                </Probe>
                <Probe label="Node.js">
                  <span className="font-mono text-[13px]">
                    {server.probe.nodeVersion ?? "not installed"}
                  </span>
                </Probe>
                <Probe label="Python">
                  <span className="font-mono text-[13px]">
                    {server.probe.pythonVersion ?? "not installed"}
                  </span>
                </Probe>
                <Probe label="systemd" title={server.probe.systemdState}>
                  {server.probe.systemdState}
                </Probe>
              </>
            ) : null}
            <Probe label="Key fingerprint" wrap title={server.keyFingerprint}>
              <span className="font-mono text-[12px]">{server.keyFingerprint}</span>
            </Probe>
          </dl>
          <p className="mt-4 mb-2 text-muted-foreground">
            Make a new key if this one may have been seen by someone else. You then add it in Nest and test again.
          </p>
          <ConfirmDialog
            trigger={
              <Button variant="outline" className="px-3">
                New key
              </Button>
            }
            title="Generate a new key?"
            description="The old key stops working once you remove it in the Nest dashboard, and you must add the new one."
            confirmLabel="Generate key"
            pendingLabel="Generating…"
            onConfirm={rotate}
          />
        </AdvancedSection>
      </div>
    </section>
  );
}

export function ConnectFlow({ servers }: { servers: ServerView[] }) {
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const first = servers.length === 0;
  const hasProjects = servers.some((s) => s.projectCount > 0);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setCreating(true);
    try {
      const res = await api<{ server: { id: string } }>("/api/servers", {
        body: { nestUsername: username.trim() },
      });
      setCreatedId(res.server.id);
      setUsername("");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the key");
    } finally {
      setCreating(false);
    }
  }

  const form = (
    <form data-tour="nest-username" onSubmit={create} className="flex flex-wrap items-start gap-2">
      <div className="min-w-[220px] flex-1 max-sm:basis-full">
        <label htmlFor="nest-user" className="sr-only">
          Nest username
        </label>
        <Input
          id="nest-user"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder="your-nest-username"
          autoComplete="off"
          spellCheck={false}
          aria-invalid={Boolean(error)}
          aria-describedby="nest-user-help"
          className="font-mono"
        />
        <p
          id="nest-user-help"
          role={error ? "alert" : undefined}
          className={cn("mt-1.5 text-label", error ? "text-destructive" : "text-muted-foreground")}
        >
          {error ?? (
            <>
              The name you log in with, as in <code className="font-mono">ssh username@hackclub.app</code>.
            </>
          )}
        </p>
      </div>
      <Button type="submit" loading={creating} disabled={!username.trim()} className="px-3 max-sm:w-full">
        {creating ? "Creating…" : "Create key"}
      </Button>
    </form>
  );

  return (
    <div className="motion-enter mx-auto w-full max-w-[720px] space-y-6">
      <PageHeader
        title="Connect a Nest server"
        description="Egg signs in to your container with a key made just for it. You stay in control: removing the key in the Nest dashboard ends our access."
        actions={<DocsLink href="/docs/servers#servers-connection" topic="connecting a server" className="max-sm:hidden" />}
      />

      {servers.map((s) => (
        <ServerCard key={s.id} initial={s} hasProjects={hasProjects} focusOnMount={s.id === createdId} />
      ))}

      {first ? (
        <section aria-labelledby="add-heading" className="rounded-lg bg-card p-5 shadow-border-small">
          <h2 id="add-heading" className="text-title-2">
            Add your server
          </h2>
          <p className="mt-1 text-muted-foreground">
            Three short steps. You need a Nest container first.{" "}
            <OutsideLink href={NEST_GUIDES_URL} className="touch-target link inline-flex items-center gap-1">
              New to Nest? Read the guides
            </OutsideLink>
          </p>
          <p className="mt-4 mb-4 text-label text-muted-foreground">
            You are on step 1 of {CONNECT_STEPS.length}.
          </p>
          <ol className="space-y-5">
            <Step n={1} state="current">
              {form}
            </Step>
            <Step n={2} state="todo">
              <p className="text-muted-foreground">Your public key appears here after step 1.</p>
            </Step>
            <Step n={3} state="todo">
              <p className="text-muted-foreground">One button checks that everything works.</p>
            </Step>
          </ol>
        </section>
      ) : (
        <AdvancedSection
          title="Add another server"
          summary="Connect one more Nest container"
          forceOpen={Boolean(error)}
        >
          {form}
        </AdvancedSection>
      )}

      <Alert tone="warning">
        This key gives Egg the same access as your own login, because SSH into Nest lands in a
        root shell inside your container. Only connect a container you are happy to deploy to.
      </Alert>
    </div>
  );
}
