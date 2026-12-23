"use client";

import { useCallback, useEffect, useId, useState, useTransition, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowClockwiseIcon } from "@phosphor-icons/react";
import { api } from "@/components/api";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { ConfirmDialog } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { groupContainerContents } from "@/lib/container-contents-view";
import type { Inventory, OrphanEntry, ProjectEntry } from "@/server/inventory";
import type { UnitState } from "@/server/ssh/inventory-probe";

export type ContainerImportCandidate = {
  candidateId: string;
  projectId: string;
  projectName: string;
  branch: string;
  sha: string;
  port: number;
};

type ImportPlan = {
  id: string;
  expiresAt: string;
  unit: string;
  workDir: string;
  commit: string;
  port: number;
  candidateId: string;
  originalServiceDisabledOnSuccess: boolean;
  persistentData: string;
};

type PlannedImport = ImportPlan & {
  projectId: string;
  projectName: string;
  branch: string;
  candidatePort: number;
};

type RepositoryDrift = {
  projectId: string;
  branch: string;
  headSha: string;
  deployedSha: string | null;
  needsDeployment: boolean;
};

type RecoveryLock = {
  serverId: string;
  holder: string | null;
  lockAt: string | null;
  jobId: string | null;
  jobState: string | null;
  workerId: string | null;
  heartbeatAt: string | null;
  deploymentState: string | null;
};

type RecoveryJob = {
  jobId: string;
  deploymentId: string;
  workerId: string | null;
  heartbeatAt: string | null;
  state: string;
  serverId: string;
};

type RecoveryInspection = {
  locks: RecoveryLock[];
  jobs: RecoveryJob[];
  adoptions: Array<{ id: string; projectId: string; confirmedAt: string | null; resolution: string }>;
};

const SERVICE_STATE_LABEL: Record<UnitState, string> = {
  running: "Running",
  starting: "Starting",
  failed: "Crashed",
  stopped: "Stopped",
  unknown: "Unknown",
};

function errorMessage(error: unknown) {
  return error instanceof Error && error.message ? error.message : "The request could not be completed.";
}

function errorCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error
    ? (error as { code?: unknown }).code
    : undefined;
}

function formatUtc(value: string) {
  return `${new Date(value).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function ReauthLink({ href, message }: { href: string; message: string }) {
  return (
    <Alert tone="warning" role="alert" className="mt-3">
      <span>{message} </span>
      <a className="link underline" href={href}>Confirm your sign-in</a>
    </Alert>
  );
}

function Section({
  id,
  title,
  count,
  description,
  action,
  children,
}: {
  id: string;
  title: string;
  count?: number;
  description: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="overflow-hidden rounded-lg bg-background shadow-border">
      <header className="flex flex-wrap items-start justify-between gap-2 border-b px-4 py-3">
        <div className="min-w-0">
          <h2 id={id} className="font-semibold tracking-[-0.02em]">{title}</h2>
          <p className="mt-0.5 text-label text-muted-foreground">{description}</p>
        </div>
        {count !== undefined ? (
          <span className="rounded-md bg-muted px-2 py-0.5 text-label tabular" aria-label={`${count} items`}>
            {count}
          </span>
        ) : null}
        {action ? <div className="sm:ml-auto">{action}</div> : null}
      </header>
      {children}
    </section>
  );
}

function StateTag({ state }: { state: UnitState }) {
  const tone = state === "running" ? "text-[var(--tone-success-icon)]" : state === "failed" ? "text-destructive" : "text-muted-foreground";
  return <span className={`font-medium ${tone}`}>{SERVICE_STATE_LABEL[state]}</span>;
}

function ProjectRow({
  project,
  missing = false,
  children,
}: {
  project: ProjectEntry;
  missing?: boolean;
  children?: ReactNode;
}) {
  return (
    <li className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Link className="font-medium underline-offset-4 hover:underline" href={`/projects/${project.slug}`}>
            {project.name}
          </Link>
          <span className="rounded-md bg-muted px-1.5 py-0.5 text-micro text-muted-foreground">
            {missing ? "Known to Egg · service missing" : "Managed by Egg"}
          </span>
        </div>
        <p className="mt-1 break-all font-mono text-label text-muted-foreground">
          {project.service?.unit ?? (project.port > 0 ? `Production port ${project.port}` : "Production service not found")}
        </p>
        {project.service ? (
          <p className="mt-1 text-label">
            <StateTag state={project.service.state} />
            {project.service.detail ? <span className="ml-2 text-muted-foreground">{project.service.detail}</span> : null}
          </p>
        ) : (
          <p className="mt-1 text-label text-muted-foreground">
            Egg has this project, but no production service unit was found on this container.
          </p>
        )}
        {project.folderKb !== null ? (
          <p className="mt-1 text-label text-muted-foreground">Project folder: {(project.folderKb / 1024).toFixed(1)} MB</p>
        ) : null}
        {project.service?.execStart ? (
          <details className="mt-1 text-label text-muted-foreground">
            <summary className="inline-flex min-h-8 cursor-pointer items-center underline-offset-4 hover:underline">What it runs</summary>
            <p className="mt-1 break-all font-mono">{project.service.execStart}</p>
          </details>
        ) : null}
      </div>
      {children ? <div className="flex shrink-0 flex-wrap items-center gap-2 sm:justify-end">{children}</div> : null}
    </li>
  );
}

function OrphanRow({ item, children }: { item: OrphanEntry; children?: ReactNode }) {
  const kind = item.kind === "folder" ? "Folder" : item.kind === "preview" ? "Preview service" : "Service";
  return (
    <li className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="break-all font-mono font-medium">{item.id}</span>
          <span className="rounded-md bg-muted px-1.5 py-0.5 text-micro text-muted-foreground">{kind}</span>
          <span className="rounded-md bg-muted px-1.5 py-0.5 text-micro text-muted-foreground">Found but not managed</span>
        </div>
        <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-label text-muted-foreground">
          {item.state ? <StateTag state={item.state} /> : null}
          {item.ports.length > 0 ? <span>Listening on {item.ports.join(", ")}</span> : null}
          {item.kind === "folder" && item.sizeKb !== null ? <span>{(item.sizeKb / 1024).toFixed(1)} MB</span> : null}
        </p>
        {item.detail ? <p className="mt-1 text-label text-muted-foreground">{item.detail}</p> : null}
        {item.execStart ? (
          <details className="mt-1 text-label text-muted-foreground">
            <summary className="inline-flex min-h-8 cursor-pointer underline-offset-4 hover:underline">What it runs</summary>
            <p className="mt-1 break-all font-mono">{item.execStart}</p>
          </details>
        ) : null}
      </div>
      {children ? <div className="flex shrink-0 flex-wrap items-center gap-2 sm:justify-end">{children}</div> : null}
    </li>
  );
}

function AdoptionImportForm({
  serverId,
  unit,
  candidates,
  candidateError,
}: {
  serverId: string;
  unit: string;
  candidates: ContainerImportCandidate[];
  candidateError?: string | null;
}) {
  const router = useRouter();
  const id = useId();
  const [candidateId, setCandidateId] = useState("");
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<PlannedImport | null>(null);
  const [freshAuth, setFreshAuth] = useState<{ href: string; message: string } | null>(null);
  const [success, setSuccess] = useState(false);

  if (candidates.length === 0) {
    return <p className="text-label text-muted-foreground">{candidateError ?? "No eligible Egg preview is available for import."}</p>;
  }

  async function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const candidate = candidates.find((item) => item.candidateId === candidateId);
    if (!candidate) return;
    setPreparing(true);
    setError(null);
    setFreshAuth(null);
    setSuccess(false);
    setPlan(null);
    try {
      const result = await api<{ plan: ImportPlan }>(`/api/projects/${candidate.projectId}/adoption`, {
        body: { unit, candidateId: candidate.candidateId },
      });
      setPlan({
        ...result.plan,
        projectId: candidate.projectId,
        projectName: candidate.projectName,
        branch: candidate.branch,
        candidatePort: candidate.port,
      });
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setPreparing(false);
    }
  }

  async function confirmImport() {
    if (!plan) return;
    try {
      await api(`/api/projects/${plan.projectId}/adoption/${plan.id}/confirm`, { body: { confirm: true } });
      setPlan(null);
      setSuccess(true);
      router.refresh();
    } catch (requestError) {
      if (errorCode(requestError) === "reauth_required") {
        setFreshAuth({
          href: `/api/auth/reauth?next=${encodeURIComponent(`/container/${serverId}`)}`,
          message: errorMessage(requestError),
        });
      }
      throw requestError;
    }
  }

  return (
    <div className="min-w-0 space-y-2">
      <form className="flex w-full flex-col gap-2 sm:w-72" onSubmit={prepare}>
        <label className="text-label font-medium" htmlFor={`${id}-candidate`}>Egg project and ready preview</label>
        <select
          id={`${id}-candidate`}
          className="h-10 w-full min-w-0 rounded-md border bg-background px-2 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          value={candidateId}
          onChange={(event) => setCandidateId(event.target.value)}
          required
        >
          <option value="" disabled>Choose a preview</option>
          {candidates.map((candidate) => (
            <option key={candidate.candidateId} value={candidate.candidateId}>
              {candidate.projectName} · {candidate.branch} · {candidate.sha.slice(0, 7)} · port {candidate.port}
            </option>
          ))}
        </select>
        <Button type="submit" variant="outline" disabled={!candidateId} loading={preparing}>
          {preparing ? "Checking service…" : "Prepare import"}
        </Button>
      </form>
      {error ? <Alert tone="error" role="alert">{error}</Alert> : null}
      {freshAuth ? <ReauthLink {...freshAuth} /> : null}
      {success ? <Alert tone="success" role="status">The service import completed.</Alert> : null}
      {plan ? (
        <ConfirmDialog
          trigger={<Button type="button" variant="destructive">Review import of {unit}</Button>}
          title={`Import ${unit} into ${plan.projectName}?`}
          description={
            <div className="space-y-2">
              <p>
                Egg will copy the checked preview into production and stop the existing service.
                {plan.originalServiceDisabledOnSuccess
                  ? " After a successful cutover, Egg will disable the original service at boot."
                  : " The original service is already disabled at boot and will stay that way."}
              </p>
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-label">
                <dt className="text-muted-foreground">Repository branch</dt><dd>{plan.branch}</dd>
                <dt className="text-muted-foreground">Commit</dt><dd className="break-all font-mono">{plan.commit}</dd>
                <dt className="text-muted-foreground">Production port</dt><dd>{plan.port}</dd>
                <dt className="text-muted-foreground">Existing files</dt><dd>{plan.workDir}</dd>
              </dl>
              <p>{plan.persistentData}</p>
              <p className="text-label text-muted-foreground">This plan expires {new Date(plan.expiresAt).toLocaleString()}.</p>
            </div>
          }
          confirmLabel="Import service"
          pendingLabel="Importing…"
          tone="destructive"
          onConfirm={confirmImport}
        />
      ) : null}
      {plan ? <p className="text-label text-muted-foreground">Preview port {plan.candidatePort}; the existing service is checked again before cutover.</p> : null}
    </div>
  );
}

function ReconcileAction({ projectId }: { projectId: string }) {
  const router = useRouter();
  const [state, setState] = useState<
    | { kind: "idle" | "loading" }
    | { kind: "checked"; drift: RepositoryDrift }
    | { kind: "error"; message: string }
    | { kind: "done"; message: string }
  >({ kind: "idle" });

  async function inspect() {
    setState({ kind: "loading" });
    try {
      const drift = await api<RepositoryDrift>(`/api/projects/${projectId}/reconcile`);
      setState({ kind: "checked", drift });
    } catch (requestError) {
      setState({ kind: "error", message: errorMessage(requestError) });
    }
  }

  async function reconcile(expectedSha: string) {
    try {
      const result = await api<{ deploymentId: string | null; alreadyCurrent: boolean }>(
        `/api/projects/${projectId}/reconcile`,
        { body: { confirm: true, expectedSha } }
      );
      setState({
        kind: "done",
        message: result.alreadyCurrent ? "This commit is already current." : "The missed push is queued for deployment.",
      });
      router.refresh();
    } catch (requestError) {
      setState({ kind: "error", message: errorMessage(requestError) });
      throw requestError;
    }
  }

  return (
    <div className="flex min-w-0 flex-col items-start gap-2">
      <Button type="button" variant="outline" size="sm" loading={state.kind === "loading"} disabled={state.kind === "loading"} onClick={() => void inspect()}>
        {state.kind === "loading" ? "Checking GitHub…" : "Check for missed pushes"}
      </Button>
      {state.kind === "error" ? <Alert tone="error" role="alert" className="max-w-xl">{state.message}</Alert> : null}
      {state.kind === "done" ? <Alert tone="success" role="status" className="max-w-xl">{state.message}</Alert> : null}
      {state.kind === "checked" ? (
        state.drift.needsDeployment ? (
          <div className="space-y-2">
            <p className="text-label text-muted-foreground" role="status">
              GitHub {state.drift.branch} is at {state.drift.headSha.slice(0, 7)}; Egg last deployed {state.drift.deployedSha?.slice(0, 7) ?? "no production commit"}.
            </p>
            <ConfirmDialog
              trigger={<Button type="button" size="sm">Reconcile this commit</Button>}
              title="Queue the missed push?"
              description={`Egg will queue production commit ${state.drift.headSha} from ${state.drift.branch}. If the branch changes before the request, Egg will ask you to review it again.`}
              confirmLabel="Queue deployment"
              pendingLabel="Queueing…"
              onConfirm={() => reconcile(state.drift.headSha)}
            />
          </div>
        ) : (
          <p className="text-label text-muted-foreground" role="status">
            Egg is up to date with GitHub on {state.drift.branch} ({state.drift.headSha.slice(0, 7)}).
          </p>
        )
      ) : null}
    </div>
  );
}

function recoveryLockFor(job: RecoveryJob, locks: RecoveryLock[]) {
  return locks.find((lock) =>
    lock.serverId === job.serverId &&
    (lock.holder === job.deploymentId || lock.holder === `recovery:${job.deploymentId}`)
  );
}

function RecoveryJobAction({
  serverId,
  job,
  lockAt,
  onRecovered,
}: {
  serverId: string;
  job: RecoveryJob & { workerId: string };
  lockAt: string;
  onRecovered: () => Promise<void>;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const shortId = job.deploymentId.slice(0, 8);
  return (
    <div className="space-y-3 px-4 py-3">
      <div className="min-w-0">
        <p className="font-medium">Interrupted deployment <span className="font-mono">{shortId}</span></p>
        <p className="mt-1 break-all text-label text-muted-foreground">
          Worker {job.workerId} · last heartbeat {job.heartbeatAt ? new Date(job.heartbeatAt).toLocaleString() : "unknown"}
        </p>
      </div>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <label className="flex items-start gap-2 text-label">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
            className="mt-0.5 size-4 accent-primary"
          />
          <span>I confirmed the previous worker and its remote commands have stopped.</span>
        </label>
        <ConfirmDialog
          trigger={<Button type="button" variant="destructive" size="sm" disabled={!confirmed}>Recover interrupted build</Button>}
          title={`Recover deployment ${shortId}?`}
          description="Egg will fence the stale guard, stop the recorded remote build scopes and fail the interrupted job. A still-active deployment will be marked errored so you can redeploy or roll back."
          confirmLabel="Recover build"
          pendingLabel="Recovering…"
          tone="destructive"
          onConfirm={async () => {
            await api(`/api/admin/recovery/${serverId}`, {
              body: {
                confirm: true,
                workerStoppedConfirmed: true,
                workerId: job.workerId,
                holder: job.deploymentId,
                lockAt,
              },
            });
            setConfirmed(false);
            await onRecovered();
          }}
        />
      </div>
    </div>
  );
}

function RecoveryPanel({
  serverId,
  projectIds,
  isAdmin,
}: {
  serverId: string;
  projectIds: string[];
  isAdmin: boolean;
}) {
  const [inspection, setInspection] = useState<RecoveryInspection | null>(null);
  const [loading, setLoading] = useState(isAdmin);
  const [error, setError] = useState<string | null>(null);

  const inspect = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setInspection(await api<RecoveryInspection>("/api/admin/recovery"));
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setLoading(false);
    }
  }, []);

  // The first load runs from here without setting state first (loading starts true for an administrator).
  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    api<RecoveryInspection>("/api/admin/recovery")
      .then((result) => {
        if (!cancelled) setInspection(result);
      })
      .catch((requestError) => {
        if (!cancelled) setError(errorMessage(requestError));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isAdmin]);

  const jobs = inspection?.jobs.filter((job) => job.serverId === serverId) ?? [];
  const locks = inspection?.locks.filter((lock) => lock.serverId === serverId) ?? [];
  const activeAdoptions = inspection?.adoptions.filter((item) => projectIds.includes(item.projectId)) ?? [];
  const unpairedLocks = locks.filter((lock) =>
    !jobs.some((job) => lock.holder === job.deploymentId || lock.holder === `recovery:${job.deploymentId}`)
  );

  return (
    <Section
      id="container-recovery-heading"
      title="Build recovery"
      count={isAdmin && inspection ? jobs.length + unpairedLocks.length + activeAdoptions.length : undefined}
      description="Inspect interrupted build guards for this server. Recovery is restricted to instance administrators."
      action={isAdmin ? (
        <Button type="button" variant="ghost" size="sm" loading={loading} onClick={() => void inspect()}>
          Refresh recovery
        </Button>
      ) : null}
    >
      {!isAdmin ? (
        <p className="px-4 py-4 text-label text-muted-foreground">Only an instance administrator can inspect or recover interrupted builds.</p>
      ) : loading ? (
        <p className="px-4 py-4 text-label text-muted-foreground" role="status">Checking build recovery…</p>
      ) : error ? (
        <div className="p-4"><Alert tone="error" role="alert">{error}</Alert></div>
      ) : !inspection ? (
        <div className="p-4"><Button type="button" variant="outline" onClick={() => void inspect()}>Try recovery inspection again</Button></div>
      ) : jobs.length === 0 && unpairedLocks.length === 0 && activeAdoptions.length === 0 ? (
        <div className="px-4">
          <EmptyState size="compact" title="No interrupted builds need recovery" description="Egg found no stale build jobs or guards for this server." />
        </div>
      ) : (
        <div className="divide-y">
          {jobs.map((job) => {
            const lock = recoveryLockFor(job, locks);
            const lockAt = lock?.lockAt ?? job.heartbeatAt;
            return (
              <div key={job.jobId}>
                {job.workerId && lockAt ? (
                  <RecoveryJobAction
                    serverId={serverId}
                    job={{ ...job, workerId: job.workerId }}
                    lockAt={lockAt}
                    onRecovered={inspect}
                  />
                ) : (
                  <div className="px-4 py-3">
                    <p className="font-medium">Interrupted deployment <span className="font-mono">{job.deploymentId.slice(0, 8)}</span></p>
                    <p className="mt-1 text-label text-muted-foreground">This job is read-only because the recovery route has no worker or stale lock timestamp to verify.</p>
                  </div>
                )}
              </div>
            );
          })}
          {unpairedLocks.map((lock) => (
            <div key={`${lock.serverId}:${lock.holder}`} className="px-4 py-3">
              <p className="font-medium">Stale build guard needs manual review</p>
              <p className="mt-1 break-all text-label text-muted-foreground">
                {lock.holder ?? "Unknown holder"} · {lock.jobId ? "no stale running job was returned" : "no running job is attached"}. This recovery API cannot safely act on this guard.
              </p>
            </div>
          ))}
          {activeAdoptions.map((item) => (
            <div key={item.id} className="px-4 py-3">
              <p className="font-medium">An app import guard is still active</p>
              <p className="mt-1 text-label text-muted-foreground">{item.resolution}</p>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

export function ContainerContentsClient({
  serverId,
  serverLabel,
  inventory,
  inventoryError,
  importCandidates,
  importCandidateError = null,
  isAdmin,
}: {
  serverId: string;
  serverLabel: string;
  inventory: Inventory | null;
  inventoryError: string | null;
  importCandidates: ContainerImportCandidate[];
  importCandidateError?: string | null;
  isAdmin: boolean;
}) {
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const view = inventory ? groupContainerContents(inventory) : null;
  const knownProjectIds = inventory?.projects.map((project) => project.projectId) ?? [];

  return (
    <div className="motion-enter space-y-6">
      <PageHeader
        title="Container contents"
        description={<span>{serverLabel}{inventory ? <> · Last checked <time dateTime={inventory.checkedAt}>{formatUtc(inventory.checkedAt)}</time></> : null}</span>}
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              className="max-sm:flex-1"
              loading={refreshing}
              onClick={() => startRefresh(() => router.refresh())}
            >
              <ArrowClockwiseIcon aria-hidden="true" />
              {refreshing ? "Refreshing…" : inventory ? "Refresh" : "Try again"}
            </Button>
      <Button variant="ghost" render={<Link href="/container" />} className="max-sm:flex-1">
              All containers
            </Button>
          </>
        }
      />

      {inventoryError ? (
        <Alert tone="error" title="Could not read the container" role="alert">{inventoryError}</Alert>
      ) : null}

      {inventory && view ? (
        <>
          <dl className="grid gap-3 sm:grid-cols-3">
            <div className="rounded-lg bg-background p-3 shadow-border">
              <dt className="text-label text-muted-foreground">Disk</dt>
              <dd className="mt-1 font-medium tabular">
                {inventory.disk
                ? `${(inventory.disk.usedMb / 1024).toFixed(1)} / ${(inventory.disk.totalMb / 1024).toFixed(1)} GiB`
                  : "Not reported"}
              </dd>
            </div>
            <div className="rounded-lg bg-background p-3 shadow-border">
              <dt className="text-label text-muted-foreground">systemd</dt>
              <dd className="mt-1 font-medium">{inventory.hasSystemctl ? "Available" : "Not detected"}</dd>
            </div>
            <div className="rounded-lg bg-background p-3 shadow-border">
              <dt className="text-label text-muted-foreground">Listening ports</dt>
              <dd className="mt-1 font-medium tabular">{inventory.portsKnown ? inventory.ports.length : "Unavailable"}</dd>
            </div>
          </dl>

          {inventory.conflicts.length > 0 ? (
            <Alert tone="warning" title="Port conflicts" role="status">
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {inventory.conflicts.map((conflict) => (
                  <li key={conflict.projectId}>{conflict.name} expects port {conflict.port}, held by {conflict.heldBy.label}.</li>
                ))}
              </ul>
            </Alert>
          ) : null}

          {view.isEmpty ? (
            <EmptyState
              title="No services or folders were found"
              description="Egg did not find managed projects, leftover files or other listening ports on this container."
              action={<Button variant="outline" render={<Link href="/projects" />}>Go to projects</Button>}
            />
          ) : null}

          {!inventory.portsKnown ? (
            <Alert tone="note" title="Port inspection is unavailable">
              This container has neither ss nor netstat, so Egg could not inspect listening ports.
            </Alert>
          ) : null}

          {!view.isEmpty ? (
            <>
              <Section
                id="container-managed-heading"
                title="Managed by Egg"
                count={view.managedProjects.length + view.managedPreviews.length + view.managedLeftovers.length}
                description="Egg-owned production and preview services, plus Egg-managed leftovers."
              >
                {view.managedProjects.length + view.managedPreviews.length + view.managedLeftovers.length === 0 ? (
                  <div className="px-4">
                    <EmptyState size="compact" title="No Egg-managed services found" description="Projects without a production service are listed below." />
                  </div>
                ) : (
                  <ul className="divide-y">
                    {view.managedProjects.map((project) => (
                      <ProjectRow key={project.projectId} project={project}>
                        <ReconcileAction projectId={project.projectId} />
                      </ProjectRow>
                    ))}
                    {view.managedPreviews.map(({ project, preview }) => (
                      <li key={`${project.projectId}:${preview.unit}`} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                        <div className="min-w-0">
                          <p className="font-medium">{project.name} · preview</p>
                          <p className="mt-1 break-all font-mono text-label text-muted-foreground">{preview.unit}</p>
                          <p className="mt-1 text-label text-muted-foreground">
                            {preview.branch} · port {preview.port} · <StateTag state={preview.state} />
                          </p>
                        </div>
                        <Link href={`/projects/${project.slug}`} className="link text-label">Open project</Link>
                      </li>
                    ))}
                    {view.managedLeftovers.map((item) => (
                      <li key={item.id} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="break-all font-mono font-medium">{item.id}</span>
                            <span className="rounded-md bg-muted px-1.5 py-0.5 text-micro text-muted-foreground">Egg-managed leftover</span>
                          </div>
                          <p className="mt-1 text-label text-muted-foreground">{item.state ? SERVICE_STATE_LABEL[item.state] : item.kind}</p>
                        </div>
                        <Link href="/container#container-orphans" className="link text-label">Review leftovers</Link>
                      </li>
                    ))}
                  </ul>
                )}
              </Section>

              <Section
                id="container-unmanaged-heading"
                title="Found but not managed"
                count={view.unmanagedItems.length + view.otherPorts.length}
                description="Services, folders and listening ports that Egg does not manage. Import is available for supported systemd services."
              >
                {view.unmanagedItems.length === 0 && view.otherPorts.length === 0 ? (
                  <div className="px-4">
                    <EmptyState size="compact" title="No unmanaged items found" description="Everything Egg could inspect belongs to a project or is not listening on a port." />
                  </div>
                ) : (
                  <ul className="divide-y">
                    {view.unmanagedItems.map((item) => (
                      <OrphanRow key={item.id} item={item}>
                        {item.kind === "service" && !item.id.startsWith("egg-") ? (
                          <AdoptionImportForm serverId={serverId} unit={item.id} candidates={importCandidates} candidateError={importCandidateError} />
                        ) : (
                          <p className="text-label text-muted-foreground">This item has no supported import route.</p>
                        )}
                      </OrphanRow>
                    ))}
                    {view.otherPorts.map((port) => (
                      <li key={port.port} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                        <p className="min-w-0 break-all">
                          <span className="font-mono font-medium">Port {port.port}</span>
                          <span className="ml-2 text-label text-muted-foreground">{port.process ?? "Process name unavailable"}</span>
                          {port.pid !== null ? <span className="ml-2 text-label text-muted-foreground">PID {port.pid}</span> : null}
                          <span className="ml-2 text-label text-muted-foreground">{port.addresses.join(", ")}</span>
                        </p>
                        <span className="text-label text-muted-foreground">Read-only</span>
                      </li>
                    ))}
                  </ul>
                )}
              </Section>

              <Section
                id="container-missing-heading"
                title="Known to Egg but missing"
                count={view.missingProjects.length}
                description="These projects are saved in Egg, but their production systemd service was not found. Check GitHub for a missed push before deploying."
              >
                {view.missingProjects.length === 0 ? (
                  <div className="px-4">
                    <EmptyState size="compact" title="No missing project services" description="Every Egg project on this server has a production service unit." />
                  </div>
                ) : (
                  <ul className="divide-y">
                    {view.missingProjects.map((project) => (
                      <ProjectRow key={project.projectId} project={project} missing>
                        <ReconcileAction projectId={project.projectId} />
                      </ProjectRow>
                    ))}
                  </ul>
                )}
              </Section>
            </>
          ) : null}

          {inventory.otherPorts.length > 0 && !inventory.portsHaveProcesses ? (
            <p className="text-label text-muted-foreground">The container did not share process names, so port ownership could not be confirmed.</p>
          ) : null}

        </>
      ) : null}

      <RecoveryPanel serverId={serverId} projectIds={knownProjectIds} isAdmin={isAdmin} />
    </div>
  );
}
