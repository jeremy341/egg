"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { CaretRightIcon, PencilSimpleIcon, TrashIcon } from "@phosphor-icons/react";
import { api } from "@/components/api";
import { Swap } from "@/components/motion/swap";
import { PushWebhookCard } from "@/components/push-webhook-card";
import { GitConnectionCard, hasGitConnection } from "@/components/git-connection-card";
import { GithubBuildCard } from "@/components/github-build-card";
import { HomepageFeedCard } from "@/components/homepage-feed-card";
import { StatisticsCard } from "@/components/statistics-card";
import { AlertsCard, DeployHookCard, NotificationsCard, StatusPageCard } from "@/components/project-automation";
import { ScheduledJobsCard } from "@/components/scheduled-jobs-card";
import { PageHeader } from "@/components/page-header";
import { buildBody, ProjectBuildFields, toBuildForm, type BuildForm } from "@/components/project-build-fields";
import { EnvImportButton } from "@/components/env-import";
import { ENV_TARGET_LABEL, EnvHelp } from "@/components/env-help";
import { Card, Label } from "@/components/settings-ui";
import { SettingsNav } from "@/components/settings-nav";
import { Alert } from "@/components/ui/alert";
import { ConfirmDialog } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { PixelAvatar } from "@/components/ui/pixel-avatar";
import { AdvancedSection } from "@/components/ui/advanced-section";
import type { ProjectView } from "@/server/queries";
import { cn } from "@/lib/utils";
import { AppPowerCard } from "@/components/app-power-card";
import { CleanupCard } from "@/components/cleanup-card";
import { AccessProtectionCard } from "@/components/access-protection-card";
import { DbBackupCard } from "@/components/db-backup-card";
import { ProjectDatabasesCard } from "@/components/project-databases-card";
import { BuildSecretsCard } from "@/components/build-secrets-card";
import { ProjectReferenceHelp, type ReferenceTarget } from "@/components/project-reference-help";
import { ImageSourceCard } from "@/components/image-source-card";
import { ScorePreviewCard } from "@/components/score-preview-card";
import { SecurityChecksCard } from "@/components/security-checks-card";
import { AlertRulesCard } from "@/components/alert-rules-card";
import { MoveProjectCard } from "@/components/move-project";
import { ResourceLimitsCard } from "@/components/resource-limits-card";
import { HostingOptions, StartCommandHelp, runtimeHint, type TargetCapabilities } from "@/components/hosting-options";
import { ContainerDeploymentFields, containerConfigurationError, containerDeploymentBody, defaultContainerForm } from "@/components/container-deployment-fields";
import { serverAddress } from "@/lib/site";
import { RELEASE_COMMAND_TIMEOUT_SECONDS } from "@/lib/release-command";
import { wouldBlankStoredValue } from "@/lib/env-values";
import { changedFields, mergeServerValues, useResetAfterLeaving, useServerForm, useServerValue } from "@/components/kept-page-state";

type EnvVar = { id: string; key: string; target: "all" | "production" | "preview" };

/** One heading for a group of cards. */
function Section({ id, title, description, children }: { id: string; title: string; description?: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="space-y-6">
      <div className="border-b pb-2">
        <h2 id={id} className="text-sm font-medium">
          {title}
        </h2>
        {description ? <p className="mt-1 text-label text-muted-foreground">{description}</p> : null}
      </div>
      {children}
    </section>
  );
}

/** A short disclosure for help text. Settings belong in SettingsGroup. */
function Help({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <details className={cn("disclosure", className)}>
      <summary className="touch-target -mx-1 w-fit items-center gap-1.5 rounded-sm px-1 py-1.5 text-label font-medium max-sm:min-h-10">
        <CaretRightIcon aria-hidden="true" className="disclosure-caret size-4" />
        {label}
      </summary>
      <div className="mt-3">{children}</div>
    </details>
  );
}

function openGroup(root: HTMLElement | null) {
  const details = root?.querySelector("details");
  if (details) details.open = true;
}

/**
 * A folded group of settings most people never change. It opens itself when a
 * link points at something inside it, when `problem` is set, or when a card
 * inside it shows a new error.
 */
function SettingsGroup({
  title,
  summary,
  problem = false,
  className,
  children,
}: {
  title: string;
  summary: string;
  problem?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  // Latched, so fixing a mistake does not fold the field away while it is being typed in.
  const [hadProblem, setHadProblem] = useState(problem);
  if (problem && !hadProblem) setHadProblem(true);

  // forceOpen cannot reopen a group the person folded again, so open it directly.
  useEffect(() => {
    if (problem) openGroup(rootRef.current);
  }, [problem]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const seen = new WeakSet<Element>();
    const openForNewErrors = () => {
      // Some cards show a load error as an error-toned Alert with no role.
      for (const alert of root.querySelectorAll('[role="alert"], [data-slot="alert"][data-tone="error"]')) {
        if (seen.has(alert)) continue;
        seen.add(alert);
        openGroup(root);
      }
    };
    const openForHash = () => {
      const target = document.getElementById(window.location.hash.slice(1));
      if (!target || !root.contains(target)) return;
      openGroup(root);
      target.scrollIntoView();
    };
    openForNewErrors();
    openForHash();
    const observer = new MutationObserver(openForNewErrors);
    observer.observe(root, { childList: true, subtree: true });
    window.addEventListener("hashchange", openForHash);
    return () => {
      observer.disconnect();
      window.removeEventListener("hashchange", openForHash);
    };
  }, []);

  return (
    <div ref={rootRef} className={className}>
      <AdvancedSection title={title} summary={summary} forceOpen={hadProblem}>
        {children}
      </AdvancedSection>
    </div>
  );
}

/** A named set of fields inside a settings group. */
function FieldGroup({ id, title, summary, children }: { id: string; title: string; summary: string; children: ReactNode }) {
  return (
    <div role="group" aria-labelledby={id} className="grid gap-4 sm:grid-cols-2">
      <div className="sm:col-span-2">
        <h3 id={id} className="font-medium">
          {title}
        </h3>
        <p className="text-label text-muted-foreground">{summary}</p>
      </div>
      {children}
    </div>
  );
}

/** How often the running app can be checked, in seconds. An empty value follows the server's schedule. */
const CHECK_INTERVALS = [
  { value: "60", label: "Every minute" },
  { value: "120", label: "Every 2 minutes" },
  { value: "300", label: "Every 5 minutes" },
  { value: "600", label: "Every 10 minutes" },
  { value: "900", label: "Every 15 minutes" },
];

/** The build and run fields as the form holds them. */
function runForm(project: ProjectView) {
  return {
    port: project.listenPort === null ? "" : String(project.listenPort),
    deploymentMode: project.deploymentMode,
    startCommand: project.startCommand ?? "",
    releaseCommand: project.releaseCommand ?? "",
    productionBranch: project.branch,
    healthPath: project.healthPath,
    healthTimeout: String(project.healthTimeoutSeconds),
    healthInterval: project.healthIntervalSeconds === null ? "" : String(project.healthIntervalSeconds),
    healthDeployInterval: String(project.healthDeployIntervalSeconds),
    healthDeployWait: String(project.healthDeployWaitSeconds),
    autoDeploy: project.autoDeploy,
    privateSubmodules: project.privateSubmodules,
  };
}

function containerForm(project: ProjectView) {
  return {
    dockerfilePath: project.dockerfilePath ?? defaultContainerForm.dockerfilePath,
    composeFilePath: project.composeFilePath ?? defaultContainerForm.composeFilePath,
    composeService: project.composeService ?? defaultContainerForm.composeService,
    containerPort: project.containerPort === null ? "" : String(project.containerPort ?? defaultContainerForm.containerPort),
  };
}

/** What the fields mean to the API. */
function runBody(
  project: ProjectView,
  pushDeploys: boolean,
  form: ReturnType<typeof runForm>,
  container: ReturnType<typeof containerForm>,
  build: BuildForm | undefined,
): Record<string, unknown> {
  return {
    listenPort: project.workloadKind === "worker" ? (form.port.trim() === "" ? null : Number(form.port)) : Number(form.port),
    deploymentMode: form.deploymentMode,
    ...containerDeploymentBody(form.deploymentMode, project.workloadKind, container),
    startCommand: form.startCommand.trim() || null,
    releaseCommand: form.releaseCommand.trim() || null,
    productionBranch: form.productionBranch.trim(),
    healthIntervalSeconds: form.healthInterval === "" ? null : Number(form.healthInterval),
    ...(project.workloadKind === "web"
      ? {
          healthPath: form.healthPath.trim() || "/",
          healthTimeoutSeconds: Number(form.healthTimeout),
          healthDeployIntervalSeconds: Number(form.healthDeployInterval),
          healthDeployWaitSeconds: Number(form.healthDeployWait),
        }
      : {}),
    autoDeploy: pushDeploys && form.autoDeploy,
    privateSubmodules: form.privateSubmodules,
    ...(build ? buildBody(build) : {}),
  };
}

/** The mode and its fields only mean something together, so a change to one sends them all. */
const CONTAINER_KEYS = ["deploymentMode", "dockerfilePath", "composeFilePath", "composeService", "containerPort"];

function runChanges(saved: Record<string, unknown>, now: Record<string, unknown>) {
  const changes = changedFields(saved, now);
  if (CONTAINER_KEYS.some((key) => key in changes)) {
    for (const key of CONTAINER_KEYS) if (key in now) changes[key] = now[key];
  }
  return changes;
}

export function ProjectSettings({
  project,
  env: initialEnv,
  currentDeploymentId = null,
  referenceTargets = [],
}: {
  project: ProjectView;
  env: EnvVar[];
  /** The live production deployment, or null before the first one. */
  currentDeploymentId?: string | null;
  /** The owner's other projects on the same server, for `${project:<id>}` references. */
  referenceTargets?: ReferenceTarget[];
}) {
  const router = useRouter();

  // ---- build and run settings
  // This page is kept while hidden, so the fields follow newer props and a save sends only what changed.
  const run = useServerForm(runForm(project));
  const { form, setForm } = run;
  // Runtime, install, build, output and root directory load after the page does.
  const [buildState, setBuildState] = useState<{ base: BuildForm; form: BuildForm } | null>(null);
  const build = buildState?.form ?? null;
  /** Read again each time the page is shown, so it keeps what the person typed. */
  const loadBuild = (next: BuildForm) =>
    setBuildState((s) => (s ? mergeServerValues(s.form, s.base, s.base, next) : { base: next, form: next }));
  const editBuild = (next: BuildForm) => setBuildState((s) => ({ base: s?.base ?? next, form: next }));
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [capabilities, setCapabilities] = useState<TargetCapabilities | null>(null);
  const containerFields = useServerForm(containerForm(project));
  const { form: container, setForm: setContainer } = containerFields;
  const containerError = containerConfigurationError(form.deploymentMode, project.workloadKind, container);
  const [capabilityError, setCapabilityError] = useState<string | null>(null);
  const [capabilityAttempt, setCapabilityAttempt] = useState(0);
  const githubPush = project.repoUrl.startsWith("https://github.com/") && project.repo !== null;
  const pushDeploys = githubPush || project.pushWebhook?.configured === true;

  useEffect(() => {
    let live = true;
    async function loadCapabilities() {
      try {
        const capabilities = await api<TargetCapabilities>(
          `/api/servers/${project.serverId}/capabilities`,
        );
        if (live) {
          setCapabilities(capabilities);
          setCapabilityError(null);
        }
      } catch (error) {
        if (live) {
          setCapabilityError(
            error instanceof Error ? error.message : "Could not load target capabilities.",
          );
        }
      }
    }
    void loadCapabilities();
    return () => { live = false; };
  }, [project.serverId, capabilityAttempt]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaveMsg(null);
    const changes = runChanges(
      runBody(project, pushDeploys, run.base, containerFields.base, buildState?.base),
      runBody(project, pushDeploys, form, container, build ?? undefined),
    );
    if (Object.keys(changes).length === 0) {
      setSaveMsg({ ok: true, text: "Nothing had changed, so nothing was saved." });
      router.refresh();
      return;
    }
    setSaving(true);
    try {
      await api(`/api/projects/${project.id}`, { method: "PATCH", body: changes });
      run.markSaved(form);
      containerFields.markSaved(container);
      if (build) setBuildState((s) => (s ? { ...s, base: build } : s));
      setSaveMsg({ ok: true, text: "Saved. Build and run changes apply to the next deployment." });
      router.refresh();
    } catch (err) {
      setSaveMsg({ ok: false, text: err instanceof Error ? err.message : "Could not save" });
    } finally {
      setSaving(false);
    }
  }

  // ---- environment variables
  const [env, setEnv] = useServerValue(initialEnv);
  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const [target, setTarget] = useState<EnvVar["target"]>("all");
  const [envError, setEnvError] = useState<string | null>(null);
  const [envSaving, setEnvSaving] = useState(false);
  const [editing, setEditing] = useState(false);
  const valueRef = useRef<HTMLInputElement>(null);

  /** Values are never sent back, so editing means typing a new one for the same name. */
  function editEnv(v: EnvVar) {
    setKey(v.key);
    setTarget(v.target);
    setValue("");
    setEditing(true);
    valueRef.current?.focus();
  }

  async function addEnv(e: React.FormEvent) {
    e.preventDefault();
    setEnvError(null);
    if (wouldBlankStoredValue(env, key, target, value)) {
      setEnvError(`${key.trim()} is already stored. Type a new value: saving a blank one would erase it.`);
      return;
    }
    setEnvSaving(true);
    try {
      const res = await api<{ env: EnvVar[] }>(`/api/projects/${project.id}/env`, {
        method: "POST",
        body: { key, value, target },
      });
      setEnv(res.env);
      setKey("");
      setValue("");
      setEditing(false);
    } catch (err) {
      setEnvError(err instanceof Error ? err.message : "Could not save");
    } finally {
      setEnvSaving(false);
    }
  }

  /**
   * Throws on failure so the confirm dialog can show the message. The row is
   * removed just after the dialog has closed, so focus can return somewhere
   * real instead of to a trigger that no longer exists.
   */
  async function removeEnv(id: string) {
    await api(`/api/projects/${project.id}/env/${id}`, { method: "DELETE" });
    window.setTimeout(() => {
      setEnv((list) => list.filter((v) => v.id !== id));
      if (window.matchMedia("(pointer: fine)").matches) {
        document.getElementById("env-key")?.focus();
      }
    }, 180);
  }


  // ---- danger zone
  const [confirm, setConfirm] = useState("");
  const [removeRemote, setRemoteRemoval] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [protectedNow, setProtectedNow] = useServerValue(project.deletionProtected);
  const [protectionError, setProtectionError] = useState<string | null>(null);

  async function setProtection(on: boolean) {
    setProtectionError(null);
    try {
      await api(`/api/projects/${project.id}`, { method: "PATCH", body: { deletionProtected: on } });
      setProtectedNow(on);
      router.refresh();
    } catch (err) {
      setProtectionError(err instanceof Error ? err.message : "Could not change deletion protection");
    }
  }

  const leaving = useResetAfterLeaving(() => {
    setDeleting(false);
    setConfirm("");
  });

  async function destroy() {
    setDeleting(true);
    setDeleteError(null);
    try {
      await api(`/api/projects/${project.id}${removeRemote ? "?remote=1" : ""}`, {
        method: "DELETE",
      });
      leaving();
      router.push("/projects");
      router.refresh();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : "Could not delete");
      setDeleting(false);
    }
  }

  const canDelete = confirm === project.slug;

  return (
    <div className="motion-enter w-full max-w-[936px]">
      <PageHeader
        leading={<PixelAvatar seed={project.slug} size={40} />}
        title="Settings"
        description={`${project.name} on ${serverAddress({ host: project.serverHost, nestUsername: project.nestUsername })}`}
      />
      <div className="grid gap-10 lg:grid-cols-[176px_minmax(0,720px)]">
        <SettingsNav />

        <div className="min-w-0 space-y-10">
          <Section id="section-build" title="Build">
          {project.deploymentMode === "image" ? <ImageSourceCard project={project} /> : null}
          <Card
            id="run-heading"
            title="Build and Run"
            description="Choose what gets deployed. The build and run settings are filled in for you."
            docsHref="/docs/projects#projects-settings"
            docsTopic="project settings"
            footer={
              <>
                <p
                  role="status"
                  className={cn(
                    "text-label",
                    saveMsg?.ok === false ? "text-destructive" : "text-muted-foreground"
                  )}
                >
                  <Swap value={saveMsg?.text ?? "idle"}>
                    {saveMsg?.text ??
                      (containerError
                        ? "Fix the container setting under Build and run settings to save."
                        : "Changes apply to the next deployment.")}
                  </Swap>
                </p>
                <Button type="submit" form="run-form" loading={saving} disabled={!build || Boolean(containerError)}>
                  {saving ? "Saving…" : "Save"}
                </Button>
              </>
            }
          >
            <form id="run-form" onSubmit={save} className="grid gap-4 sm:grid-cols-2">
              {project.workloadKind === "web" && (
                <div className="sm:col-span-2">
                  <p className="mb-1.5 text-label text-muted-foreground">Web address</p>
                  {project.domains.length > 0 ? (
                    <ul className="space-y-1">
                      {project.domains.map((domain) => (
                        <li key={domain} className="break-all">
                          <a href={`https://${domain}`} target="_blank" rel="noreferrer" className="touch-target link inline-flex min-h-6 items-center">
                            {domain}
                            <span className="sr-only"> (opens in a new tab)</span>
                          </a>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p>No domain yet.</p>
                  )}
                  <p className="mt-1 text-label text-muted-foreground">
                    <Link href="/domains" className="touch-target link inline-flex min-h-6 items-center">
                      Manage domains
                    </Link>
                  </p>
                </div>
              )}
              <div>
                <Label htmlFor="ps-branch">Production branch</Label>
                <Input
                  id="ps-branch"
                  value={form.productionBranch}
                  onChange={(e) => setForm({ ...form, productionBranch: e.target.value })}
                  className="font-mono"
                />
              </div>
              <label className="touch-target inline-flex min-h-10 items-center gap-2 self-end sm:min-h-9">
                <input
                  type="checkbox"
                  checked={form.autoDeploy}
                  disabled={!pushDeploys}
                  onChange={(e) => setForm({ ...form, autoDeploy: e.target.checked })}
                />
                Deploy automatically on push
              </label>
              {!pushDeploys && <p className="text-label text-muted-foreground sm:col-span-2">{project.pushWebhook ? "Set up the push webhook below to deploy automatically." : "Use manual deployments or a Deploy Hook (under Automation below). Automatic push deployment needs a verified provider webhook."}</p>}
              {hasGitConnection(project) && (
                <div className="sm:col-span-2">
                  <label className="touch-target inline-flex min-h-10 items-center gap-2 sm:min-h-9">
                    <input
                      type="checkbox"
                      checked={form.privateSubmodules}
                      onChange={(e) => setForm({ ...form, privateSubmodules: e.target.checked })}
                      aria-describedby="ps-submodules-note"
                    />
                    Fetch private submodules
                  </label>
                  <p id="ps-submodules-note" className="text-label text-muted-foreground">
                    Anyone who can push to this repository can then pull any repository on the same host that your Git connection can read.
                  </p>
                </div>
              )}

              <SettingsGroup
                title="Build and run settings"
                summary="Workload, runtime, commands, port and health checks. Most projects never change these."
                problem={containerError !== null || capabilityError !== null || saveMsg?.ok === false}
                className="sm:col-span-2"
              >
                <div className="space-y-6">
                  <FieldGroup id="ps-run-group" title="How it runs" summary="Where the app runs and how it starts.">
                    <HostingOptions prefix="ps" workloadKind={project.workloadKind} workloadLocked deploymentMode={form.deploymentMode} capabilities={capabilities} onWorkloadChange={() => {}} onModeChange={(value) => setForm({ ...form, deploymentMode: value })} />
                    {capabilityError && <Alert role="alert" tone="error" className="sm:col-span-2" action={<Button type="button" variant="outline" size="sm" onClick={() => { setCapabilityError(null); setCapabilityAttempt((attempt) => attempt + 1); }}>Try again</Button>}>Could not load target capabilities: {capabilityError} Container modes remain unavailable until the check succeeds.</Alert>}
                    <ContainerDeploymentFields prefix="ps" mode={form.deploymentMode} workloadKind={project.workloadKind} value={container} onChange={setContainer} />
                    {containerError && <p role="alert" className="text-label text-destructive sm:col-span-2">{containerError}</p>}
                    <div>
                      <Label htmlFor="ps-port">{project.workloadKind === "worker" ? "Listen port (optional)" : "Port"}</Label>
                      <Input
                        id="ps-port"
                        inputMode="numeric"
                        value={form.port}
                        onChange={(e) => setForm({ ...form, port: e.target.value })}
                        className="font-mono"
                      />
                      {project.workloadKind === "worker" && <p className="text-label text-muted-foreground">Fill this only if the bot must receive webhooks over HTTP. A domain can point at it once it is set. Leave it empty to keep the worker closed.</p>}
                    </div>
                    <div className="sm:col-span-2">
                      <Label htmlFor="ps-start">Start command</Label>
                      <Input
                        id="ps-start"
                        value={form.startCommand}
                        placeholder={runtimeHint(build?.runtime ?? project.runtime)}
                        onChange={(e) => setForm({ ...form, startCommand: e.target.value })}
                        className="font-mono"
                        aria-describedby="ps-start-help"
                      />
                      <StartCommandHelp runtime={build?.runtime ?? project.runtime} id="ps-start-help" />
                    </div>
                  </FieldGroup>
                  <FieldGroup
                    id="ps-checks-group"
                    title="Health checks"
                    summary={project.workloadKind === "worker" ? "How often Egg checks that the worker is running." : "How Egg decides whether the app is up, during a deploy and afterwards."}
                  >
                    {project.workloadKind === "web" && (
                      <>
                        <div>
                          <Label htmlFor="ps-health">Health check path</Label>
                          <Input
                            id="ps-health"
                            value={form.healthPath}
                            onChange={(e) => setForm({ ...form, healthPath: e.target.value })}
                            className="font-mono"
                          />
                        </div>
                        <div>
                          <Label htmlFor="ps-health-timeout">Answer timeout (seconds)</Label>
                          <Input
                            id="ps-health-timeout"
                            inputMode="numeric"
                            value={form.healthTimeout}
                            onChange={(e) => setForm({ ...form, healthTimeout: e.target.value })}
                            aria-describedby="ps-health-timeout-note"
                          />
                          <p id="ps-health-timeout-note" className="mt-1.5 text-label text-muted-foreground">A slower answer counts as a failed check. 1 to 30.</p>
                        </div>
                      </>
                    )}
                    <div className={project.workloadKind === "web" ? "sm:col-span-2" : undefined}>
                      <Label htmlFor="ps-health-interval">Check the running {project.workloadKind === "worker" ? "worker" : "app"}</Label>
                      <NativeSelect
                        id="ps-health-interval"
                        value={form.healthInterval}
                        onChange={(e) => setForm({ ...form, healthInterval: e.target.value })}
                        aria-describedby="ps-health-interval-note"
                      >
                        <option value="">On the server&apos;s schedule</option>
                        {/* The API accepts any number of seconds, so a value set there stays selectable. */}
                        {project.healthIntervalSeconds !== null && !CHECK_INTERVALS.some((i) => i.value === String(project.healthIntervalSeconds)) && (
                          <option value={project.healthIntervalSeconds}>Every {project.healthIntervalSeconds} seconds</option>
                        )}
                        {CHECK_INTERVALS.map((i) => <option key={i.value} value={i.value}>{i.label}</option>)}
                      </NativeSelect>
                      <p id="ps-health-interval-note" className="mt-1.5 text-label text-muted-foreground">
                        The server&apos;s schedule is every 5 minutes unless its operator changed it. How many failed checks count as down is set under{" "}
                        <a href="#alerts-heading" className="link">Alerts</a>.
                      </p>
                    </div>
                    {project.workloadKind === "web" && (
                      <>
                        <div>
                          <Label htmlFor="ps-health-wait">Deploy wait (seconds)</Label>
                          <Input
                            id="ps-health-wait"
                            inputMode="numeric"
                            value={form.healthDeployWait}
                            onChange={(e) => setForm({ ...form, healthDeployWait: e.target.value })}
                            aria-describedby="ps-health-wait-note"
                          />
                          <p id="ps-health-wait-note" className="mt-1.5 text-label text-muted-foreground">How long a new release may take to answer before the deploy fails. 10 to 600.</p>
                        </div>
                        <div>
                          <Label htmlFor="ps-health-pause">Pause between deploy checks (seconds)</Label>
                          <Input
                            id="ps-health-pause"
                            inputMode="numeric"
                            value={form.healthDeployInterval}
                            onChange={(e) => setForm({ ...form, healthDeployInterval: e.target.value })}
                            aria-describedby="ps-health-pause-note"
                          />
                          <p id="ps-health-pause-note" className="mt-1.5 text-label text-muted-foreground">How long to wait before asking a starting release again. 1 to 30.</p>
                        </div>
                      </>
                    )}
                  </FieldGroup>
                  <FieldGroup id="ps-build-group" title="How it builds" summary="The commands that turn your code into a running app. Change them if a build fails.">
                    <ProjectBuildFields
                      projectId={project.id}
                      workloadKind={project.workloadKind}
                      build={build}
                      onLoad={loadBuild}
                      onChange={editBuild}
                      onCopy={(s) => {
                        if (project.workloadKind === "worker" && s.runtime === "static") {
                          setSaveMsg({ ok: false, text: "Static sites require a separate web project. These settings were not copied." });
                          return;
                        }
                        editBuild(toBuildForm(s));
                        setForm((f) => ({ ...f, startCommand: s.startCommand ?? "", releaseCommand: s.releaseCommand ?? "", healthPath: s.healthPath }));
                      }}
                    />
                    <div className="sm:col-span-2">
                      <Label htmlFor="ps-release">Release command</Label>
                      <Input
                        id="ps-release"
                        value={form.releaseCommand}
                        onChange={(e) => setForm({ ...form, releaseCommand: e.target.value })}
                        placeholder="npm run db:migrate"
                        maxLength={500}
                        autoComplete="off"
                        autoCapitalize="off"
                        spellCheck={false}
                        aria-describedby="ps-release-note"
                        className="font-mono"
                      />
                      <p id="ps-release-note" className="mt-1.5 text-label text-muted-foreground">
                        Optional. Runs once on each production deploy, after the build and before the new release goes
                        live, for example to migrate a database. If it fails or takes longer than{" "}
                        {RELEASE_COMMAND_TIMEOUT_SECONDS / 60} minutes, the deploy fails and the current release keeps
                        running. Previews and rollbacks do not run it.
                      </p>
                    </div>
                  </FieldGroup>
                </div>
              </SettingsGroup>
            </form>
          </Card>

          <ResourceLimitsCard projectId={project.id} />
          <BuildSecretsCard projectId={project.id} dockerfile={project.deploymentMode === "dockerfile"} />
          <GithubBuildCard project={project} />
          {hasGitConnection(project) ? <GitConnectionCard project={project} /> : null}
          {project.pushWebhook && project.deploymentMode !== "image" && project.repo ? <PushWebhookCard project={project} /> : null}
          </Section>

          <Section id="section-env" title="Environment">
          <Card
            id="env-heading"
            title="Environment Variables"
            description="Stored encrypted. Values are never shown again."
            docsHref="/docs/env"
            docsTopic="environment variables"
            docsLabel="Learn more"
          >
            <form
              onSubmit={addEnv}
              className="grid gap-3 sm:grid-cols-2 min-[1280px]:grid-cols-[1fr_1.4fr_130px_auto] sm:items-end"
            >
              <div>
                <Label htmlFor="env-key">Name</Label>
                <Input
                  id="env-key"
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  placeholder="API_KEY"
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono"
                />
              </div>
              <div>
                <Label htmlFor="env-value">Value</Label>
                <Input
                  id="env-value"
                  ref={valueRef}
                  placeholder={editing ? "New value" : undefined}
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono"
                />
              </div>
              <div>
                <Label htmlFor="env-target">Applies to</Label>
                <NativeSelect
                  id="env-target"
                  value={target}
                  onChange={(e) => setTarget(e.target.value as EnvVar["target"])}
                >
                  <option value="all">{ENV_TARGET_LABEL.all}</option>
                  <option value="production">{ENV_TARGET_LABEL.production}</option>
                  <option value="preview">{ENV_TARGET_LABEL.preview}</option>
                </NativeSelect>
              </div>
              {/* The stored value is never shown, so an update must carry a new one. Saving blank would erase it. */}
              <Button type="submit" disabled={!key.trim() || (editing && !value)} loading={envSaving}>
                {envSaving ? "Saving…" : editing ? "Update" : "Save"}
              </Button>
            </form>
            {envError ? (
              <Alert tone="error" role="alert" className="mt-3">
                {envError}
              </Alert>
            ) : null}

            <Help label="How variables work" className="mt-4">
              <EnvHelp />
            </Help>

            <ProjectReferenceHelp
              native={project.deploymentMode === "native"}
              targets={referenceTargets}
              onInsert={(token) => {
                setValue((current) => current + token);
                valueRef.current?.focus();
              }}
            />

            <EnvImportButton
              projectId={project.id}
              existing={env.map((v) => v.key)}
              onImported={setEnv}
            />

            {env.length > 0 ? (
              <ul className="hairline-y mt-4 overflow-hidden rounded-md shadow-border-base">
                {env.map((v) => (
                  <li key={v.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
                    <span className="min-w-0 truncate font-mono text-[13px]">{v.key}</span>
                    <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
                      <span className="mr-2 text-label">{ENV_TARGET_LABEL[v.target]}</span>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Change the value of ${v.key}`}
                        onClick={() => editEnv(v)}
                      >
                        <PencilSimpleIcon />
                      </Button>
                      <ConfirmDialog
                        tone="destructive"
                        title={`Delete ${v.key}?`}
                        description="Deployments after this one will not have it."
                        confirmLabel="Delete"
                        pendingLabel="Deleting…"
                        onConfirm={() => removeEnv(v.id)}
                        trigger={
                          <Button variant="ghost" size="icon-sm" aria-label={`Delete ${v.key}`}>
                            <TrashIcon />
                          </Button>
                        }
                      />
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-4 text-muted-foreground">No variables yet.</p>
            )}
          </Card>
          <ProjectDatabasesCard projectId={project.id} />
          </Section>

          <Section id="section-automation" title="Automation">
            <SettingsGroup
              title="Deploy hook and scheduled jobs"
              summary="Start deployments from another tool, or run commands on a timer."
            >
              <div className="space-y-6">
                <DeployHookCard project={project} />
                <ScheduledJobsCard projectId={project.id} />
              </div>
            </SettingsGroup>

            <SettingsGroup
              title="Notifications and alerts"
              summary="Chat messages, what counts as a problem, and which statistics to show."
            >
              <div className="space-y-6">
                <NotificationsCard project={project} />
                <StatisticsCard projectId={project.id} />
                <AlertsCard project={project} />
                <AlertRulesCard project={project} />
              </div>
            </SettingsGroup>

            <SettingsGroup
              title="Public pages"
              summary="A status page and a listing on the Egg homepage. Both are off until you turn them on."
            >
              <div className="space-y-6">
                <StatusPageCard project={project} />
                <HomepageFeedCard project={project} />
              </div>
            </SettingsGroup>
          </Section>

          <Section id="section-access" title="Access and reliability">
            <AccessProtectionCard projectId={project.id} />
            <SecurityChecksCard projectId={project.id} />
            <SettingsGroup
              title="Stop or start the app"
              summary={project.stoppedAt ? "This app is stopped. Its settings and data are kept." : "Take the app offline for a while without losing its settings or data."}
            >
              <AppPowerCard project={project} deploymentId={currentDeploymentId} />
            </SettingsGroup>
            <SettingsGroup
              title="Backups and config file"
              summary="Back up your database, and check what a score.yaml file declares."
            >
              <div className="space-y-6">
                <DbBackupCard projectId={project.id} />
                <ScorePreviewCard projectId={project.id} />
              </div>
            </SettingsGroup>
          </Section>

          <Section id="members-heading" title="Organization">
            <MoveProjectCard
              projectId={project.id}
              projectName={project.name}
              onMoved={(access) => {
                // Giving the project up to someone else's personal space leaves nothing here to open.
                if (access === "none") {
                  router.push("/projects");
                  return;
                }
                router.refresh();
              }}
            />
          </Section>

          <Section id="section-danger" title="Danger zone" description="These remove things. Read what each one does before you confirm.">
          <CleanupCard name={project.slug} projectId={project.id} />

          <Card
            id="protection-heading"
            title="Deletion protection"
            description="While this is on, the app cannot be deleted. Turn it off here first."
          >
            <label className="touch-target inline-flex min-h-10 items-center gap-2 sm:min-h-8">
              <input
                type="checkbox"
                checked={protectedNow}
                onChange={(e) => void setProtection(e.target.checked)}
              />
              Protect this app from deletion
            </label>
            {protectionError ? (
              <p role="alert" className="mt-2 text-label text-foreground">{protectionError}</p>
            ) : null}
            <p className="mt-3 text-label text-muted-foreground">
              Deleted apps are kept for 30 days. <Link href="/projects/trash" className="link">See Recently deleted</Link>.
            </p>
          </Card>

          <Card
            id="danger-heading"
            title="Delete Project"
            description="Removes the project from Egg. The lists below show what goes and what stays."
            tone="danger"
            footer={
              <>
                {deleteError ? (
                  <p role="alert" className="min-w-0 text-label text-foreground">
                    {deleteError}
                  </p>
                ) : null}
                <Button
                  variant={canDelete ? "destructive-solid" : "destructive"}
                  disabled={!canDelete}
                  loading={deleting}
                  onClick={() => void destroy()}
                  className="ml-auto"
                >
                  {deleting ? "Deleting…" : "Delete"}
                </Button>
              </>
            }
          >
            <label className="touch-target mb-3 inline-flex min-h-10 items-center gap-2 sm:min-h-8">
              <input
                type="checkbox"
                checked={removeRemote}
                onChange={(e) => setRemoteRemoval(e.target.checked)}
              />
              Also stop the service and delete releases on {serverAddress({ host: project.serverHost, nestUsername: project.nestUsername })}
            </label>
            <div className="mb-4 grid gap-3 text-[13px] sm:grid-cols-2">
              <div>
                <p className="font-medium">Deleted</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                  <li>The project in Egg moves to Recently deleted and is removed for good after 30 days. Deployment history and environment variables can be restored; logs and analytics cannot</li>
                  {removeRemote ? (
                    <li>On your container: the service, its scheduled jobs, previews and all releases</li>
                  ) : null}
                </ul>
              </div>
              <div>
                <p className="font-medium">Kept</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                  <li>
                    The shared data folder, <span className="font-mono">~/.egg/{project.slug}/shared</span>
                  </li>
                  <li>Your GitHub repository and the GitHub App installation</li>
                  <li>DNS records for custom domains</li>
                  {removeRemote ? null : (
                    <li>The app and its scheduled jobs keep running on your container, but Egg no longer manages them</li>
                  )}
                </ul>
              </div>
            </div>
            <Label htmlFor="del-confirm">
              Type <span className="font-mono text-foreground">{project.slug}</span> to confirm
            </Label>
            <Input
              id="del-confirm"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              autoComplete="off"
              className="font-mono"
            />
          </Card>
          </Section>
        </div>
      </div>
    </div>
  );
}
