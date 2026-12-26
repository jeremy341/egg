"use client";

import { useEffect, useEffectEvent, useId, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CheckCircleIcon } from "@phosphor-icons/react";
import { api, apiErrorCode } from "@/components/api";
import { CopyField } from "@/components/copy-field";
import { PageHeader } from "@/components/page-header";
import { Card, Label } from "@/components/settings-ui";
import { AdvancedSection } from "@/components/ui/advanced-section";
import { Alert } from "@/components/ui/alert";
import { ConfirmDialog } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { visibleInterval } from "@/components/visible-interval";
import { pushCommand, serviceNameProblem, suggestedBranch, switchOutcome, type SwitchOutcome } from "@/lib/import-guide";
import type { ImportPlanStatus, ImportPreview, ImportProject, RunningApp } from "@/server/import-setup";

type ImportPlan = {
  id: string;
  expiresAt: string;
  unit: string;
  workDir: string;
  commit: string;
  port: number;
  candidateId: string;
  originalServiceDisabledOnSuccess: boolean;
};

const POLL_MS = 5000;
/** The server's own time limits add up to less than this, so a switch still running after it is stuck. */
const MAX_WAIT_MS = 15 * 60_000;

/** Said when the switch failed and the server kept the technical reason to itself. */
const PUT_BACK =
  "The Egg copy did not start properly, so Egg put everything back. Check the project's start command and variables, build a new test copy and try again.";

const message = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "The request could not be completed.";

/** What the server accepts. Every line here is a check in server/adoption-import.ts or import-setup.ts. */
function Requirements() {
  return (
    <AdvancedSection title="What can be imported" summary="Web apps from GitHub that run as a systemd service">
      <ul className="list-disc space-y-1.5 pl-5 text-muted-foreground">
        <li>The app runs as a systemd service, from the top folder of a Git checkout inside your home folder.</li>
        <li>The checkout belongs to a GitHub repository and has no uncommitted changes.</li>
        <li>
          The service does not load an environment file (<code className="font-mono text-label">EnvironmentFile=</code>).
        </li>
        <li>The Egg project uses the same port as the running app and has no production release yet.</li>
        <li>
          Not supported: PM2, Docker, Compose, background workers and Python apps. Deploy those as a new project
          instead.
        </li>
      </ul>
    </AdvancedSection>
  );
}

function ChooseProject({ serverId, projects }: { serverId: string; projects: ImportProject[] }) {
  const ready = projects.filter((project) => project.blocked === null);
  const blocked = projects.filter((project) => project.blocked !== null);
  return (
    <div className="space-y-6">
      <Card
        id="import-project-heading"
        title="Which project should take over the app?"
        description="The app moves into an Egg project with the same GitHub repository and the same port."
        footer={
          <>
            <p className="min-w-0 flex-1 basis-64 text-label text-muted-foreground">
              No project for it yet? Create one with the port your app uses, then press{" "}
              <b className="font-medium text-foreground">Create and import the running app</b>.
            </p>
            <Link href="/new" className={buttonVariants({ variant: ready.length > 0 ? "outline" : "default" })}>
              New project
            </Link>
          </>
        }
      >
        {ready.length > 0 ? (
          <ul className="divide-y rounded-lg border">
            {ready.map((project) => (
              <li key={project.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                <div className="min-w-0">
                  <p className="font-medium">{project.name}</p>
                  <p className="break-all text-label text-muted-foreground">
                    {project.repo} · port {project.port}
                  </p>
                </div>
                <Link
                  href={`/container/${serverId}/import?project=${encodeURIComponent(project.slug)}`}
                  className={buttonVariants({ variant: "default" })}
                >
                  Choose<span className="sr-only"> {project.name}</span>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState
            size="compact"
            title="No project is ready for an import"
            description="Create a project for the app first. Your running app is not touched."
            className="py-2"
          />
        )}
      </Card>
      {blocked.length > 0 ? (
        <AdvancedSection
          title="Projects that cannot be used"
          summary={`${blocked.length} on this server, each with the reason`}
        >
          <ul className="space-y-2">
            {blocked.map((project) => (
              <li key={project.id}>
                <span className="font-medium">{project.name}</span>
                <span className="block text-label text-muted-foreground">{project.blocked}</span>
              </li>
            ))}
          </ul>
        </AdvancedSection>
      ) : null}
      <Requirements />
    </div>
  );
}

function FindStep({
  project,
  app,
  onApp,
  unit,
  onUnit,
}: {
  project: ImportProject;
  app: RunningApp | null;
  onApp: (app: RunningApp) => void;
  unit: string;
  onUnit: (unit: string) => void;
}) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const problem = unit === "" ? null : serviceNameProblem(unit);

  async function find() {
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ app: RunningApp }>(`/api/projects/${project.id}/adoption`);
      onApp(result.app);
      const running = result.app.services.filter((service) => service.running);
      if (running.length === 1) onUnit(running[0].unit);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      id="import-find-heading"
      title="1. Find the running app"
      description={`Egg looks on your server for a service that runs ${project.repo}. It only reads.`}
    >
      <div className="space-y-4">
        <Button type="button" variant={app ? "outline" : "default"} loading={busy} onClick={() => void find()}>
          {busy ? "Looking…" : app ? "Look again" : "Find my app"}
        </Button>
        {error ? <Alert tone="error" role="alert">{error}</Alert> : null}
        {app && app.services.length > 0 ? (
          <fieldset>
            <legend className="mb-2 text-label text-muted-foreground">
              {app.services.length === 1 ? "Egg found this service" : "Egg found these services. Choose the one to import"}
            </legend>
            <ul className="divide-y rounded-lg border">
              {app.services.map((service) => (
                <li key={service.unit}>
                  <label className="flex min-h-11 cursor-pointer items-start gap-3 p-3 has-disabled:cursor-default">
                    <input
                      type="radio"
                      name={`${id}-unit`}
                      className="mt-1 size-4 shrink-0"
                      checked={unit === service.unit}
                      disabled={!service.running}
                      onChange={() => onUnit(service.unit)}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block break-all font-mono text-[13px] font-medium">{service.unit}</span>
                      <span className="block break-all text-label text-muted-foreground">
                        Runs from ~/{service.folder}
                        {service.running ? "" : ". Start it first to import it."}
                      </span>
                    </span>
                    <Badge variant={service.running ? "secondary" : "outline"}>
                      {service.running ? "Running" : "Stopped"}
                    </Badge>
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>
        ) : null}
        {app && app.services.length === 0 ? (
          <Alert tone="note" role="status" title="No service found for this repository">
            The app may run with PM2, Docker or by hand, which the import does not support. If it is a systemd service,
            enter its name below.
          </Alert>
        ) : null}
        {app?.portInUse === false ? (
          <Alert tone="warning" role="status" title={`Nothing is listening on port ${project.port}`}>
            The project must use the same port as your running app.{" "}
            <Link href={`/projects/${project.slug}/settings#run-heading`} className="link underline">
              Change the port in the project settings
            </Link>
            .
          </Alert>
        ) : null}
        <AdvancedSection
          title="Enter the service name yourself"
          summary="For a service Egg did not find"
          forceOpen={app !== null && app.services.length === 0}
        >
          <Label htmlFor={`${id}-name`}>Service name</Label>
          <Input
            id={`${id}-name`}
            className="font-mono"
            value={unit}
            placeholder="my-app.service"
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={problem ? true : undefined}
            aria-describedby={`${id}-name-help`}
            onChange={(event) => onUnit(event.target.value)}
          />
          <p id={`${id}-name-help`} className="mt-1.5 text-label text-muted-foreground">
            {problem ?? (
              <>
                On your server, <code className="font-mono">systemctl list-units --type=service</code> shows the names.
              </>
            )}
          </p>
        </AdvancedSection>
      </div>
    </Card>
  );
}

function PreviewStep({
  project,
  previews,
  folder,
  previewId,
  onPreview,
}: {
  project: ImportProject;
  previews: ImportPreview[];
  folder: string | null;
  previewId: string;
  onPreview: (id: string) => void;
}) {
  const id = useId();
  const router = useRouter();
  const [branch, setBranch] = useState(suggestedBranch(project.productionBranch));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = previews.filter((preview) => preview.state === "ready");
  const working = previews.filter((preview) => preview.state === "working");
  const failed = previews.filter((preview) => preview.state === "failed");
  const name = branch.trim();
  const problem =
    name === ""
      ? "Enter a branch name."
      : name === project.productionBranch
        ? `Choose a branch other than ${project.productionBranch}. That one deploys to production.`
        : null;

  // The list comes from the server. Read it again while a build is under way.
  const waiting = working.length > 0;
  useEffect(() => {
    if (!waiting) return;
    return visibleInterval(() => router.refresh(), POLL_MS);
  }, [waiting, router]);

  async function build(event: React.FormEvent) {
    event.preventDefault();
    if (problem) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/api/projects/${project.id}/deploy`, { body: { branch: name } });
      router.refresh();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  const form = (
    <form onSubmit={build} className="space-y-4">
      <div>
        <p className="mb-1.5 text-label text-muted-foreground">
          Run this on your server{folder ? "" : ", in the app's folder"}. It puts the version that is running now on its
          own branch. Your server needs permission to push to GitHub. If it has none, push the same version from your
          own computer instead.
        </p>
        <CopyField
          label="Command that pushes the running version to a branch"
          value={pushCommand(folder, name || suggestedBranch(project.productionBranch))}
        />
      </div>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
        <div className="min-w-0 flex-1">
          <Label htmlFor={`${id}-branch`}>Branch to build</Label>
          <Input
            id={`${id}-branch`}
            className="font-mono"
            value={branch}
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={problem ? true : undefined}
            aria-describedby={problem ? `${id}-branch-help` : undefined}
            onChange={(event) => setBranch(event.target.value)}
          />
          {problem ? (
            <p id={`${id}-branch-help`} className="mt-1.5 text-label text-destructive">
              {problem}
            </p>
          ) : null}
        </div>
        <Button
          type="submit"
          variant={ready.length > 0 ? "outline" : "default"}
          loading={busy}
          disabled={problem !== null}
          className="sm:mt-6"
        >
          {busy ? "Starting…" : "Build test copy"}
        </Button>
      </div>
      {error ? <Alert tone="error" role="alert">{error}</Alert> : null}
    </form>
  );

  return (
    <Card
      id="import-preview-heading"
      title="2. Make a test copy"
      description="Egg builds the same version and runs it beside your app on another port. Your app keeps running."
    >
      <div className="space-y-4">
        <Alert tone="note">
          Add the variables your app needs in the{" "}
          <Link href={`/projects/${project.slug}/settings#env-heading`} className="link underline">
            project settings
          </Link>{" "}
          first; Egg does not copy them. Two copies run at once for a while, so take care with a bot, or with an app that
          writes to a shared database.
        </Alert>
        {ready.length > 0 ? (
          <div>
            <Label htmlFor={`${id}-ready`}>Test copy to use</Label>
            <NativeSelect id={`${id}-ready`} value={previewId} onChange={(event) => onPreview(event.target.value)}>
              {ready.map((preview) => (
                <option key={preview.id} value={preview.id}>
                  {preview.branch} · {preview.sha?.slice(0, 7)} · port {preview.port}
                </option>
              ))}
            </NativeSelect>
          </div>
        ) : null}
        <div role="status" className="space-y-2 empty:hidden">
          {working.map((preview) => (
            <p key={preview.id} className="text-muted-foreground">
              Building <span className="font-mono">{preview.branch}</span>… This page updates by itself.{" "}
              <Link href={`/projects/${project.slug}/deployments/${preview.id}`} className="link underline">
                Follow the log
              </Link>
            </p>
          ))}
          {failed.map((preview) => (
            <p key={preview.id} className="text-muted-foreground">
              The copy of <span className="font-mono">{preview.branch}</span> cannot be used.{" "}
              <Link href={`/projects/${project.slug}/deployments/${preview.id}`} className="link underline">
                See why
              </Link>
            </p>
          ))}
        </div>
        {ready.length > 0 ? (
          <AdvancedSection title="Build another test copy" summary="For when your running app has a newer version">
            {form}
          </AdvancedSection>
        ) : (
          form
        )}
      </div>
    </Card>
  );
}

function SwitchStep({
  serverId,
  project,
  unit,
  previewId,
  signInFresh,
  onDone,
}: {
  serverId: string;
  project: ImportProject;
  unit: string;
  previewId: string;
  signInFresh: boolean;
  onDone: () => void;
}) {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const [checked, setChecked] = useState<{ plan: ImportPlan; unit: string; previewId: string } | null>(null);
  const [outcome, setOutcome] = useState<Exclude<SwitchOutcome, { kind: "done" }> | null>(null);
  const [understood, setUnderstood] = useState(false);
  /** A confirm that returned no result yet: its saved state is read until it says something definite. */
  const [settling, setSettling] = useState<{ planId: string; answered: boolean; reason: string; deadline: number } | null>(null);
  const switched = useEffectEvent(onDone);

  // A check only counts for the service and the copy it was made for.
  const plan = checked && checked.unit === unit && checked.previewId === previewId ? checked.plan : null;
  const missing = serviceNameProblem(unit) ? "Finish step 1 first." : !previewId ? "Finish step 2 first." : null;
  const reauthHref = `/api/auth/reauth?next=${encodeURIComponent(`/container/${serverId}/import?project=${project.slug}`)}`;
  const askSignIn = !signInFresh || needsSignIn;

  async function check() {
    setChecking(true);
    setError(null);
    setOutcome(null);
    setChecked(null);
    setUnderstood(false);
    try {
      const result = await api<{ plan: ImportPlan }>(`/api/projects/${project.id}/adoption`, {
        body: { unit, candidateId: previewId },
      });
      setChecked({ plan: result.plan, unit, previewId });
    } catch (err) {
      setError(message(err));
    } finally {
      setChecking(false);
    }
  }

  // An effect, not a loop in the handler: a hidden page stops it, and it starts again when the page is shown.
  useEffect(() => {
    if (!settling) return;
    const { planId, reason, deadline } = settling;
    let answered = settling.answered;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      const status = await api<{ plan: ImportPlanStatus }>(`/api/projects/${project.id}/adoption/${planId}`).catch(
        () => null
      );
      if (!live) return;
      // An unused plan that has expired can no longer start, so its state is final.
      if (status?.plan.state === "planned" && Date.parse(status.plan.expiresAt) < Date.now()) answered = true;
      const next: SwitchOutcome = status ? switchOutcome(status.plan, answered, reason) : { kind: "waiting" };
      if (next.kind === "done") {
        setSettling(null);
        switched();
      } else if (next.kind !== "waiting" || Date.now() > deadline) {
        setSettling(null);
        setOutcome(next.kind === "waiting" ? { kind: "unknown" } : next);
      } else {
        timer = setTimeout(() => void read(), POLL_MS);
      }
    }
    void read();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [settling, project.id]);

  async function confirm(current: ImportPlan) {
    setError(null);
    setOutcome(null);
    try {
      await api(`/api/projects/${project.id}/adoption/${current.id}/confirm`, { body: { confirm: true } });
      onDone();
    } catch (err) {
      const code = apiErrorCode(err);
      if (code === "reauth_required") {
        setNeedsSignIn(true);
        return;
      }
      // A check is used up by one attempt. An error code means Egg itself answered.
      setChecked(null);
      setOutcome({ kind: "waiting" });
      setSettling({
        planId: current.id,
        answered: code !== undefined,
        reason: code === undefined || code === "internal" ? PUT_BACK : message(err),
        deadline: Date.now() + MAX_WAIT_MS,
      });
    }
  }

  return (
    <Card
      id="import-switch-heading"
      title="3. Check, then switch"
      description="The check changes nothing. The switch stops your current service for a moment and starts the Egg copy on the same port."
    >
      <div className="space-y-4">
        {askSignIn ? (
          <Alert
            tone="info"
            role={needsSignIn ? "alert" : undefined}
            title="Confirm it is you first"
            action={
              <a href={reauthHref} className={buttonVariants({ variant: "outline", size: "sm" })}>
                Confirm sign-in
              </a>
            }
          >
            The switch needs a sign-in from the last 5 minutes. You come back to this page afterwards.
          </Alert>
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant={plan ? "outline" : "default"}
            disabled={missing !== null || outcome?.kind === "waiting"}
            loading={checking}
            onClick={() => void check()}
          >
            {checking ? "Checking…" : plan ? "Check again" : "Check if it is ready"}
          </Button>
          {missing ? <p className="text-label text-muted-foreground">{missing}</p> : null}
        </div>
        {error ? <Alert tone="error" role="alert" title="Not ready yet">{error}</Alert> : null}
        {outcome?.kind === "waiting" ? (
          <Alert tone="info" role="status" title="Waiting for the result">
            Egg is finding out what happened. Keep this page open; it can take a few minutes.
          </Alert>
        ) : null}
        {outcome?.kind === "original-running" ? (
          <Alert tone="error" role="alert" title="Not switched. Your original service was left running or started again">
            {outcome.message}
          </Alert>
        ) : null}
        {outcome?.kind === "unknown" ? (
          <Alert tone="error" role="alert" title="Egg cannot say which copy is running">
            The switch stopped half way and Egg could not confirm the result, so it leaves the app alone and pauses
            changes to {project.name}. Look on your server which service is running. An administrator finds this import
            under Administration, Stuck work.
          </Alert>
        ) : null}
        {plan ? (
          <div className="space-y-4">
            <Alert tone="success" role="status" title="Ready to switch">
              The test copy answers and is the same version as your running app. This check is valid until{" "}
              {new Date(plan.expiresAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}.
            </Alert>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-label">
              <dt className="text-muted-foreground">Service</dt>
              <dd className="break-all font-mono">{plan.unit}</dd>
              <dt className="text-muted-foreground">Folder</dt>
              <dd className="break-all font-mono">{plan.workDir}</dd>
              <dt className="text-muted-foreground">Version</dt>
              <dd className="font-mono">{plan.commit.slice(0, 7)}</dd>
              <dt className="text-muted-foreground">Port</dt>
              <dd className="font-mono">{plan.port}</dd>
            </dl>
            <label className="flex min-h-11 cursor-pointer items-start gap-2">
              <input
                type="checkbox"
                className="mt-1 size-4 shrink-0"
                checked={understood}
                onChange={(event) => setUnderstood(event.target.checked)}
              />
              <span>I backed up the data I need, and the Egg copy can find it, for example by its full path.</span>
            </label>
            <ConfirmDialog
              trigger={
                <Button type="button" variant="destructive" disabled={askSignIn || !understood}>
                  Switch to Egg
                </Button>
              }
              tone="destructive"
              title={`Stop ${plan.unit} and switch to Egg?`}
              description={
                <>
                  Your app is offline for a moment. If the Egg copy does not answer, Egg stops it and starts your
                  original service again.
                  {plan.originalServiceDisabledOnSuccess
                    ? " When it works, the original service no longer starts at boot."
                    : ""}{" "}
                  Your original folder is not deleted. Files, uploads and databases in it are not moved to the Egg copy.
                </>
              }
              confirmLabel="Stop it and switch"
              pendingLabel="Switching…"
              onConfirm={() => confirm(plan)}
            />
          </div>
        ) : null}
      </div>
    </Card>
  );
}

/** The guided import: find the service, prove a copy works beside it, then switch after one confirmation. */
export function ImportApp({
  serverId,
  serverLabel,
  projects,
  project,
  previews,
  executing,
  signInFresh,
}: {
  serverId: string;
  serverLabel: string;
  projects: ImportProject[];
  project: ImportProject | null;
  previews: ImportPreview[];
  /** A switch for this project started and has no result yet. */
  executing: boolean;
  signInFresh: boolean;
}) {
  const [app, setApp] = useState<RunningApp | null>(null);
  const [unit, setUnit] = useState("");
  const [chosen, setChosen] = useState("");
  const [done, setDone] = useState(false);
  const ready = previews.filter((preview) => preview.state === "ready");
  const previewId = ready.some((preview) => preview.id === chosen) ? chosen : (ready[0]?.id ?? "");
  const folder = app?.services.find((service) => service.unit === unit)?.folder ?? null;

  const header = (
    <PageHeader
      title="Import a running app"
      description={
        project
          ? `Move your app on ${serverLabel} into ${project.name}. It keeps running until the last step.`
          : `Move an app you already run on ${serverLabel} into Egg. It keeps running until the last step.`
      }
      actions={
        <Link
          href={project ? `/container/${serverId}/import` : `/container/${serverId}`}
          className={buttonVariants({ variant: "ghost" })}
        >
          {project ? "Choose another project" : "Container contents"}
        </Link>
      }
    />
  );

  if (project && done) {
    return (
      <div className="motion-enter">
        {header}
        <div role="status">
          <EmptyState
            as="h2"
            icon={<CheckCircleIcon />}
            title={`${project.name} now runs in Egg`}
            description="Open the app and check it. Your old service is stopped and its folder is still on the server. Delete it yourself when you no longer need it."
            action={
              <Link href={`/projects/${project.slug}`} className={buttonVariants({ variant: "default" })}>
                Open project
              </Link>
            }
          />
        </div>
      </div>
    );
  }

  return (
    <div className="motion-enter">
      {header}
      {!project ? (
        <ChooseProject serverId={serverId} projects={projects} />
      ) : project.blocked ? (
        <Alert tone="warning" title={`${project.name} cannot take over a running app`}>
          {project.blocked}
        </Alert>
      ) : (
        <div className="space-y-6">
          {executing ? (
            <Alert tone="warning" title="A switch for this project is running or stopped half way">
              Reload this page in a few minutes. If it still says this, look on your server which service is running. An
              administrator finds this import under Administration, Stuck work.
            </Alert>
          ) : null}
          <FindStep project={project} app={app} onApp={setApp} unit={unit} onUnit={setUnit} />
          <PreviewStep
            project={project}
            previews={previews}
            folder={folder}
            previewId={previewId}
            onPreview={setChosen}
          />
          <SwitchStep
            serverId={serverId}
            project={project}
            unit={unit.trim()}
            previewId={previewId}
            signInFresh={signInFresh}
            onDone={() => setDone(true)}
          />
          <Requirements />
        </div>
      )}
    </div>
  );
}
