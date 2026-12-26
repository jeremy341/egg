"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  CubeIcon,
  GitBranchIcon,
  GithubLogoIcon,
  HardDrivesIcon,
  MagnifyingGlassIcon,
} from "@phosphor-icons/react";
import { api } from "@/components/api";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DetectedSummary,
  DetectionWarnings,
  EnvValueFields,
  useRepoDetection,
} from "@/components/env-import";
import { AdvancedSection } from "@/components/ui/advanced-section";
import { BuildLocationChoice } from "@/components/build-location-choice";
import { ProjectConflicts } from "@/components/project-conflicts";
import { HostingOptions, RUNTIME_OPTIONS, StartCommandHelp, runtimeHint, runtimeLabel, workloadForRuntime, type DeploymentMode, type TargetCapabilities, type WorkloadKind } from "@/components/hosting-options";
import { useResetAfterLeaving } from "@/components/kept-page-state";
import { NewImageApp } from "@/components/new-image-app";
import { ProviderConnections } from "@/components/provider-connections";
import { SOURCE_PROVIDERS, providerLabel, repositoryUrl, type SourceProvider } from "@/components/repository-source";
import { ContainerDeploymentFields, containerConfigurationError, containerDeploymentBody, defaultContainerForm } from "@/components/container-deployment-fields";
import type { Conflict } from "@/server/adoption";
import { onlyRunningAppInTheWay } from "@/lib/import-guide";
import type { BuildLocation } from "@/server/db/schema";
import type { RepoDetection } from "@/server/repo-detect";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import {
  LoadingRegion,
  Skeleton,
  SkeletonCard,
  SkeletonCircle,
  SkeletonRow,
  SkeletonText,
  skeletonWidth,
} from "@/components/ui/skeleton";
import { serverAddress } from "@/lib/site";

type Repo = {
  id: number;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  pushedAt: string | null;
  cloneUrl: string;
};

type Source = {
  repoUrl: string;
  repoFullName: string | null;
  installationId: number | null;
  branch: string;
  sourceProvider: SourceProvider;
  providerConnectionId: string | null;
};

export type GithubState = {
  configured: boolean;
  installUrl: string | null;
  installations: { id: number; account: string; type: string }[];
  notice: string | null;
};

type Server = { id: string; host: string; nestUsername: string; status: string };

const RUNTIMES = RUNTIME_OPTIONS;
type RuntimeValue = (typeof RUNTIMES)[number]["value"];

/** These presets have no start command of their own, so a deploy without one fails on the server. */
const NEEDS_START: readonly RuntimeValue[] = ["ruby", "rust", "php", "java", "command"];

type DetectedSettings = {
  runtime: RuntimeValue;
  installCommand: string;
  buildCommand: string;
  startCommand: string;
  outputDir: string;
};

/** Only what the person changed themselves. Everything else follows what was found in the repository. */
export type SettingEdits = Partial<DetectedSettings & { workloadKind: WorkloadKind }>;

const PRESET_DEFAULTS: DetectedSettings = { runtime: "node", installCommand: "", buildCommand: "", startCommand: "", outputDir: "" };

/**
 * The settings in use: the person's edits over what detection found. Nothing is copied into state, so a new
 * branch or folder never leaves the previous one's commands behind, and an edited field is never overwritten.
 */
export function resolveSettings(detection: RepoDetection | null, edits: SettingEdits) {
  const found: DetectedSettings = detection?.runtime
    ? {
        runtime: detection.runtime,
        installCommand: detection.commands.install ?? "",
        buildCommand: detection.commands.build ?? "",
        startCommand: detection.commands.start ?? "",
        outputDir: detection.outputDir ?? "",
      }
    : PRESET_DEFAULTS;
  // A worker cannot be a static site, so choosing one moves a detected static site to Node.js.
  const runtime = edits.runtime ?? (edits.workloadKind === "worker" && found.runtime === "static" ? "node" : found.runtime);
  // Detected commands belong to the detected preset only.
  const base = runtime === found.runtime ? found : PRESET_DEFAULTS;
  const suggestion = detection?.suggestedWorkloadKind ?? null;
  const workloadKind = workloadForRuntime(runtime, edits.workloadKind ?? suggestion ?? "web");
  const settings = {
    runtime,
    workloadKind,
    installCommand: edits.installCommand ?? base.installCommand,
    buildCommand: edits.buildCommand ?? base.buildCommand,
    startCommand: edits.startCommand ?? base.startCommand,
    outputDir: edits.outputDir ?? base.outputDir,
  };
  const matchesDetection =
    settings.runtime === found.runtime &&
    settings.installCommand === found.installCommand &&
    settings.buildCommand === found.buildCommand &&
    settings.startCommand === found.startCommand &&
    settings.outputDir === found.outputDir &&
    (suggestion === null || workloadKind === suggestion);
  return { ...settings, matchesDetection };
}

/**
 * The port in use. A bot or background worker gets none unless the person types one: most never receive HTTP,
 * and a second project on the default port would be refused.
 */
export function resolvePort(edited: string | null, workloadKind: WorkloadKind) {
  return edited ?? (workloadKind === "worker" ? "" : "3000");
}

function Label({ htmlFor, children }: { htmlFor: string; children: React.ReactNode }) {
  return (
    <label htmlFor={htmlFor} className="mb-1.5 block text-label text-muted-foreground">
      {children}
    </label>
  );
}

function Hint({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <p id={id} className="mt-1.5 text-label text-muted-foreground">
      {children}
    </p>
  );
}

function slugify(name: string) {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/g, "") || "project"
  );
}

type ConflictCheck =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "error"; message: string }
  | { status: "ok"; conflicts: Conflict[] };

/**
 * Ask the chosen container, once the inputs are valid and the person has
 * stopped typing, what is already there. Read-only. A failed check does not
 * block: the deploy looks again before it changes anything.
 */
function useConflictCheck(args: {
  serverId: string;
  slug: string;
  port: number;
  repoFullName: string | null;
  enabled: boolean;
}): ConflictCheck {
  const { serverId, slug, port, repoFullName, enabled } = args;
  const key = enabled ? `${serverId}|${slug}|${port}|${repoFullName ?? ""}` : null;
  const [loaded, setLoaded] = useState<{ key: string; result: ConflictCheck } | null>(null);

  useEffect(() => {
    if (!key) return;
    const conflictKey = key;
    let cancelled = false;
    async function checkConflicts() {
      try {
        const { conflicts } = await api<{ conflicts: Conflict[] }>("/api/projects/conflicts", {
          body: { serverId, slug, port, repoFullName },
        });
        if (!cancelled) setLoaded({ key: conflictKey, result: { status: "ok", conflicts } });
      } catch (error) {
        if (!cancelled) {
          setLoaded({
            key: conflictKey,
            result: {
              status: "error",
              message: error instanceof Error ? error.message : "Could not check this container.",
            },
          });
        }
      }
    }
    const timer = window.setTimeout(() => {
      void checkConflicts();
    }, 600);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // The key stands for every argument.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (!key) return { status: "idle" };
  if (!loaded || loaded.key !== key) return { status: "checking" };
  return loaded.result;
}

export function Configure({
  source,
  servers,
  onBack,
  onDone,
}: {
  source: Source;
  servers: Server[];
  onBack: () => void;
  /** The project is made and the page is about to move on. */
  onDone?: () => void;
}) {
  const router = useRouter();
  const repoName = (source.repoFullName ?? source.repoUrl).split("/").pop()?.replace(/\.git$/, "") ?? "project";
  const [name, setName] = useState(slugify(repoName));
  const [serverId, setServerId] = useState(servers[0]?.id ?? "");
  const [edits, setEdits] = useState<SettingEdits>({});
  const [deploymentMode, setDeploymentMode] = useState<DeploymentMode>("native");
  const [container, setContainer] = useState(defaultContainerForm);
  const [capabilityState, setCapabilityState] = useState<{ serverId: string; capabilities: TargetCapabilities | null; error: string | null } | null>(null);
  const [rootDir, setRootDir] = useState(".");
  const [branch, setBranch] = useState(source.branch);
  const [buildLocation, setBuildLocation] = useState<BuildLocation>("container");
  // Only a project linked through the GitHub app on a native target can build on GitHub: the app opens the pull
  // request and receives the release. A pasted public URL has no link, and container modes build on the server.
  const canChooseBuild = source.installationId !== null && deploymentMode === "native";
  const buildsOnGithub = canChooseBuild && buildLocation === "github";
  const [editedPort, setPort] = useState<string | null>(null);
  const [envValues, setEnvValues] = useState<Record<string, string>>({});
  const [adopted, setAdopted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const detectStatusRef = useRef<HTMLDivElement>(null);
  const advancedRef = useRef<HTMLDivElement>(null);
  // Set once the project exists, so a retry after a failed env save does not create it twice.
  const [created, setCreated] = useState<{ id: string; slug: string } | null>(null);
  // A retry sends only the variables, so the settings the project was created with stop taking edits.
  const locked = busy || created !== null;

  useEffect(() => {
    if (!serverId) return;
    let live = true;
    async function loadCapabilities() {
      try {
        const capabilities = await api<TargetCapabilities>(
          `/api/servers/${serverId}/capabilities`,
        );
        if (live) setCapabilityState({ serverId, capabilities, error: null });
      } catch (error) {
        if (live) {
          setCapabilityState({
            serverId,
            capabilities: null,
            error: error instanceof Error ? error.message : "Could not load target capabilities.",
          });
        }
      }
    }
    void loadCapabilities();
    return () => { live = false; };
  }, [serverId]);
  const capabilities = capabilityState?.serverId === serverId ? capabilityState.capabilities : null;
  const capabilityError = capabilityState?.serverId === serverId ? capabilityState.error : null;

  // Detect from the repository: what it is, and the env names it asks for.
  const repoForDetect = source.sourceProvider === "github"
    ? source.repoFullName ?? source.repoUrl.replace(/^https:\/\/github\.com\//, "")
    : source.providerConnectionId ? source.repoFullName ?? source.repoUrl : source.repoUrl;
  const detected = useRepoDetection(source.sourceProvider === "generic" ? null : {
    repo: repoForDetect,
    branch: branch.trim() || source.branch,
    installationId: source.installationId,
    rootDir,
    sourceProvider: source.sourceProvider,
    providerConnectionId: source.providerConnectionId,
  });
  const detection = detected.status === "ok" ? detected.detection : null;

  // Detection is applied automatically; see resolveSettings for why the person's own edits always win.
  const { runtime, workloadKind, installCommand, buildCommand, startCommand, outputDir, matchesDetection } =
    resolveSettings(detection, edits);
  const port = resolvePort(editedPort, workloadKind);
  const edit = (change: SettingEdits) => setEdits((current) => ({ ...current, ...change }));

  /** Detected names from the repository plus the token names a detected bot framework reads. */
  const envRows = detection
    ? [...detection.env, ...detection.suggestedEnv.filter((s) => !detection.env.some((e) => e.name === s.name))]
    : [];

  /** Drop the person's edits and go back to what was found, keeping a workload that detection has no say on. */
  function restoreDetected() {
    if (!detection?.runtime) return;
    const found = detection.runtime;
    setEdits((current) =>
      detection.suggestedWorkloadKind || !current.workloadKind
        ? {}
        : { workloadKind: workloadForRuntime(found, current.workloadKind) }
    );
  }

  /** The pressed folder button disappears while the folder is read, so focus moves to the progress message. */
  function pickRoot(dir: string) {
    detectStatusRef.current?.focus();
    setRootDir(dir);
  }

  // The button that opened this step is gone; focus belongs to the new step.
  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, []);

  // The same rule as the server isValidSlug: it must end with a letter or digit.
  const nameOk = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(name);
  const hint = runtimeHint(runtime);
  const modeReady = capabilities ? capabilities.deploymentModes[deploymentMode] === true : deploymentMode === "native";
  const runtimeReady = !capabilities || capabilities.runtimes.includes(runtime);
  const containerError = containerConfigurationError(deploymentMode, workloadKind, container);

  const portNumber = Number(port);
  // The server's rule (server/projects.ts): 1024 to 65535, except the preview range 20000 to 29999.
  const portOk =
    port.trim() !== "" &&
    Number.isInteger(portNumber) &&
    portNumber >= 1024 &&
    portNumber <= 65535 &&
    (portNumber < 20000 || portNumber > 29999);
  const check = useConflictCheck({
    serverId,
    slug: name,
    port: portNumber,
    repoFullName: source.repoFullName ?? (source.sourceProvider === "github" ? repoForDetect.replace(/\.git$/, "") : null),
    enabled: workloadKind === "web" && servers.length > 0 && Boolean(serverId) && nameOk && portOk,
  });
  const blocking = check.status === "ok" ? check.conflicts.filter((c) => c.blocking) : [];

  // Deploying while the repository is still being read would silently use the Node.js defaults.
  const detecting = detected.status === "loading";
  const portBlocks = (workloadKind === "web" || port.trim() !== "") && !portOk;
  const startMissing = deploymentMode === "native" && NEEDS_START.includes(runtime) && !startCommand.trim() && !detecting;
  const unknownProject = detection !== null && detection.runtime === null && !edits.runtime;
  // The app being moved into Egg is itself what blocks the deploy. The project can then be saved without one,
  // and the guided import takes over. The kinds listed here are the ones that import supports.
  const canImport =
    onlyRunningAppInTheWay(blocking) &&
    source.sourceProvider === "github" &&
    workloadKind === "web" &&
    deploymentMode === "native" &&
    runtime !== "python" &&
    !buildsOnGithub;
  const portInTheWay = blocking.some((c) => c.kind === "port" || c.kind === "process");

  /** Why the button is off, said next to it, so the reason is never only inside a closed section. */
  const whyDisabled = !nameOk
    ? "Fix the project name to continue."
    : !branch.trim()
      ? "Enter the production branch under Advanced to continue."
      : portBlocks
        ? "Fix the port under Advanced to continue."
        : !modeReady
          ? "This server is not ready to run the app that way. Change “How it runs” under Advanced."
          : !runtimeReady
            ? "This server cannot run that app type. Change “Application preset” under Advanced."
            : containerError
              ? "Fix the container settings under Advanced to continue."
              : detecting
                ? "Wait a moment while Egg reads your code."
                : null;

  // Anything inside Advanced that is invalid, unavailable or in the way opens it.
  const attention = [
    portBlocks && "port",
    !modeReady && "mode",
    !runtimeReady && "runtime",
    containerError && "container",
    !branch.trim() && "branch",
    portInTheWay && "conflict",
    startMissing && "start",
    unknownProject && "unknown",
  ]
    .filter(Boolean)
    .join(" ");
  // Once opened it stays open: closing it the moment a value becomes valid would hide the field being typed in.
  const [needsOpen, setNeedsOpen] = useState(false);
  if (attention && !needsOpen) setNeedsOpen(true);
  // A later problem reopens it, even if the person had folded it away since.
  useEffect(() => {
    if (attention) advancedRef.current?.querySelector("details")?.setAttribute("open", "");
  }, [attention]);

  const summary = [
    deploymentMode === "native" ? runtimeLabel(runtime) : deploymentMode === "compose" ? "Docker Compose" : "Dockerfile",
    workloadKind === "worker" ? "background app" : "web app",
    `branch ${branch.trim() || "not set"}`,
    rootDir.trim() && rootDir.trim() !== "." ? `folder ${rootDir.trim()}` : null,
    port.trim() ? `port ${port.trim()}` : "no port",
    startCommand.trim() ? `starts with ${startCommand.trim()}` : null,
    canChooseBuild ? (buildsOnGithub ? "built by GitHub Actions" : "built on your server") : null,
    adopted ? "automatic deploys off" : null,
  ]
    .filter(Boolean)
    .join(" · ");

  /** Create the project, then deploy it, or hand it to the guided import when `importInstead` is set. */
  async function submit(importInstead = false) {
    setError(null);
    setBusy(true);
    try {
      let project = created;
      if (!project) {
        const response = await api<{ project: { id: string; slug: string } }>("/api/projects", {
          body: {
            serverId,
            name,
            slug: name,
            repoUrl: source.repoUrl,
            repoFullName: source.repoFullName,
            installationId: source.installationId,
            sourceProvider: source.sourceProvider,
            providerConnectionId: source.providerConnectionId,
            productionBranch: branch,
            rootDir: rootDir || ".",
            runtime,
            workloadKind,
            deploymentMode,
            ...containerDeploymentBody(deploymentMode, workloadKind, container),
            startCommand: startCommand.trim() || null,
            installCommand: installCommand.trim() || null,
            buildCommand: buildCommand.trim() || null,
            outputDir: runtime === "static" ? outputDir.trim() || null : null,
            listenPort: workloadKind === "worker" ? (port.trim() === "" ? null : Number(port)) : Number(port),
            autoDeploy: source.sourceProvider === "github" && source.installationId !== null && !adopted && !importInstead,
            // The server turns automatic deploys off for an adopted project.
            adopted: adopted || importInstead,
            ...(canChooseBuild ? { buildLocation } : {}),
          },
        });
        project = response.project;
        setCreated(project);
      }
      // Only names the user gave a value become variables, through the normal env path.
      for (const e of envRows) {
        const value = envValues[e.name] ?? "";
        if (!value) continue;
        try {
          await api(`/api/projects/${project.id}/env`, { body: { key: e.name, value, target: "all" } });
        } catch (err) {
          throw new Error(
            `The project was created, but ${e.name} was not saved: ${err instanceof Error ? err.message : "error"}. ${
              buildsOnGithub ? "Add it in the project settings." : "Press Deploy to try again."
            }`
          );
        }
      }
      if (importInstead) {
        onDone?.();
        router.push(`/container/${serverId}/import?project=${encodeURIComponent(project.slug)}`);
        return;
      }
      if (buildsOnGithub) {
        // A GitHub Actions build waits for a release that only the workflow can send, and the workflow is not
        // there yet. Go to the guided setup instead of starting a deployment that would wait for nothing.
        onDone?.();
        router.push(`/projects/${project.slug}/settings#builds-heading`);
        return;
      }
      const dep = await api<{ deployment: { id: string } }>(
        `/api/projects/${project.id}/deploy`,
        { body: {} }
      );
      onDone?.();
      router.push(`/projects/${project.slug}/deployments/${dep.deployment.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
      setBusy(false);
    }
  }

  if (servers.length === 0) {
    return (
      <div className="motion-enter mx-auto w-full max-w-[600px]">
        <EmptyState
          icon={<HardDrivesIcon />}
          title="Connect a server first"
          description="Projects are deployed to a Nest container."
          action={<Button render={<Link href="/connect" />}>Connect a server</Button>}
        />
      </div>
    );
  }

  return (
    <section
      aria-labelledby="new-heading"
      className="motion-enter mx-auto w-full max-w-[600px] rounded-lg bg-card p-5 shadow-border-small"
    >
      <h1
        id="new-heading"
        ref={headingRef}
        tabIndex={-1}
        className="text-title-2 focus:outline-none focus-visible:outline-none"
      >
        New project
      </h1>

      <div className="mt-5 rounded-md bg-[var(--ds-gray-100)] px-3 py-2.5">
        <p className="text-caption font-normal text-muted-foreground">Importing from {providerLabel(source.sourceProvider)}</p>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="flex min-w-0 items-center gap-1.5 font-medium">
            {source.sourceProvider === "github" ? <GithubLogoIcon aria-hidden="true" className="size-4 shrink-0" /> : <GitBranchIcon aria-hidden="true" className="size-4 shrink-0" />}
            <span className="truncate">
              {source.repoFullName ?? source.repoUrl.replace("https://github.com/", "")}
            </span>
          </span>
        </p>
      </div>

      <div data-tour="project-settings">
        <div ref={detectStatusRef} tabIndex={-1} role="status" aria-live="polite" className="empty:hidden">
          {detected.status === "loading" ? (
            <p className="mt-5 text-label text-muted-foreground">Looking at your code…</p>
          ) : detected.status === "error" ? (
            <p className="mt-5 text-label text-muted-foreground">
              {detected.message} You can still deploy: check the app type under Advanced first.
            </p>
          ) : null}
        </div>
        {source.sourceProvider === "generic" ? (
          <p className="mt-5 text-label text-muted-foreground">
            Egg cannot look inside a repository on this kind of server. It assumes a Node.js web app: if yours is
            something else, change it under Advanced.
          </p>
        ) : null}
        <fieldset disabled={locked} className="min-w-0">
          {detection ? (
            <>
              <DetectedSummary detection={detection} applied={matchesDetection} onUse={restoreDetected} onPickRoot={pickRoot} />
              <DetectionWarnings warnings={detection.warnings} />
            </>
          ) : null}

          <div className="mt-5 grid gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="np-server">Nest server</Label>
              <NativeSelect id="np-server" value={serverId} onChange={(e) => setServerId(e.target.value)} aria-describedby="np-server-help">
                {servers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {serverAddress(s)}
                  </option>
                ))}
              </NativeSelect>
              <Hint id="np-server-help">Where your app will run.</Hint>
            </div>
            <div>
              <Label htmlFor="np-name">Project name</Label>
              <Input
                id="np-name"
                value={name}
                onChange={(e) => setName(e.target.value.toLowerCase())}
                aria-invalid={!nameOk}
                aria-describedby={nameOk ? "np-name-help" : "np-name-error"}
                autoComplete="off"
                spellCheck={false}
              />
              {nameOk ? (
                <Hint id="np-name-help">A short name for this app in Egg.</Hint>
              ) : (
                <p id="np-name-error" className="mt-1.5 text-label text-destructive">
                  Use up to 40 lowercase letters, numbers and hyphens, starting and ending with a letter or number.
                </p>
              )}
            </div>
          </div>

        </fieldset>

        {detection ? (
          <fieldset disabled={busy} className="min-w-0">
            <EnvValueFields
              env={envRows}
              values={envValues}
              onChange={(name, value) => setEnvValues((v) => ({ ...v, [name]: value }))}
            />
          </fieldset>
        ) : null}
        {envRows.length === 0 && !detecting ? (
          <p className="mt-4 text-label text-muted-foreground">
            Need passwords or API keys? Add them as environment variables in the project settings.
          </p>
        ) : null}

        <fieldset disabled={locked} className="min-w-0">
          <div ref={advancedRef} className="mt-5">
            <AdvancedSection summary={<span className="break-words">{summary}</span>} forceOpen={needsOpen}>
              <div className="grid gap-4 sm:grid-cols-2">
                <HostingOptions
                  prefix="np"
                  workloadKind={workloadKind}
                  deploymentMode={deploymentMode}
                  capabilities={capabilities}
                  onWorkloadChange={(value) =>
                    edit({ workloadKind: value, ...(value === "worker" && runtime === "static" ? { runtime: "node" as const } : {}) })
                  }
                  onModeChange={setDeploymentMode}
                />
                {capabilityError && <p role="status" className="text-label text-muted-foreground sm:col-span-2">Could not check target capabilities: {capabilityError} Container deployment modes remain unavailable.</p>}
                <ContainerDeploymentFields prefix="np" mode={deploymentMode} workloadKind={workloadKind} value={container} onChange={setContainer} />
                {containerError && <p role="alert" className="text-label text-destructive sm:col-span-2">{containerError}</p>}
                <div>
                  <Label htmlFor="np-runtime">Application preset</Label>
                  <NativeSelect
                    id="np-runtime"
                    value={runtime}
                    // The kind of app follows by itself (a static site is always a web app), so it is not pinned here.
                    onChange={(e) => edit({ runtime: e.target.value as RuntimeValue })}
                    aria-describedby="np-runtime-help"
                  >
                    {RUNTIMES.map((r) => (
                      <option key={r.value} value={r.value} disabled={capabilities ? !capabilities.runtimes.includes(r.value) : false}>
                        {r.label}{capabilities && !capabilities.runtimes.includes(r.value) ? " · unavailable" : ""}
                      </option>
                    ))}
                  </NativeSelect>
                  <Hint id="np-runtime-help">The language or kind of app.</Hint>
                </div>
                <div>
                  <Label htmlFor="np-branch">Production branch</Label>
                  <Input id="np-branch" value={branch} onChange={(e) => setBranch(e.target.value)} aria-invalid={!branch.trim()} aria-describedby="np-branch-help" className="font-mono" />
                  <Hint id="np-branch-help">{branch.trim() ? "The Git branch (line of work) that goes live." : "Enter the branch to deploy, often main."}</Hint>
                </div>
                <div>
                  <Label htmlFor="np-root">Root directory</Label>
                  <Input id="np-root" value={rootDir} onChange={(e) => setRootDir(e.target.value)} aria-describedby="np-root-help" className="font-mono" />
                  <Hint id="np-root-help">The folder that holds your app. A dot means the top folder.</Hint>
                </div>
                <div>
                  <Label htmlFor="np-port">{workloadKind === "worker" ? "Listen port (optional)" : "Port your app listens on"}</Label>
                  <Input
                    id="np-port"
                    inputMode="numeric"
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                    aria-invalid={portBlocks}
                    aria-describedby={portBlocks ? "np-port-error" : "np-port-help"}
                    className="font-mono"
                  />
                  {portBlocks ? (
                    <p id="np-port-error" className="mt-1.5 text-label text-destructive">
                      Use a port from 1024 to 19999 or 30000 to 65535. Ports 20000 to 29999 are for previews.
                    </p>
                  ) : workloadKind === "worker" ? (
                    <Hint id="np-port-help">Only for bots that must receive webhooks over HTTP. Leave it empty for a closed background app.</Hint>
                  ) : (
                    <Hint id="np-port-help">
                      Your app must listen on the <code className="font-mono">PORT</code> environment variable on{" "}
                      <code className="font-mono">0.0.0.0</code>.{" "}
                      <Link href="/docs/projects#projects-guarantees" className="link font-medium">
                        Learn more
                      </Link>
                    </Hint>
                  )}
                </div>
                <div className="sm:col-span-2">
                  <Label htmlFor="np-install">Install command (optional)</Label>
                  <Input id="np-install" value={installCommand} onChange={(e) => edit({ installCommand: e.target.value })} placeholder="Leave empty to use the runtime preset" aria-describedby="np-install-help" className="font-mono" />
                  <Hint id="np-install-help">Downloads the libraries your app needs.</Hint>
                </div>
                <div className="sm:col-span-2">
                  <Label htmlFor="np-start">Start command (optional)</Label>
                  <Input id="np-start" value={startCommand} onChange={(e) => edit({ startCommand: e.target.value })} placeholder={hint} className="font-mono" aria-describedby="np-start-help" />
                  <StartCommandHelp runtime={runtime} id="np-start-help" />
                </div>
                <div className={runtime === "static" ? "" : "sm:col-span-2"}>
                  <Label htmlFor="np-build">Build command (optional)</Label>
                  <Input id="np-build" value={buildCommand} onChange={(e) => edit({ buildCommand: e.target.value })} placeholder="Leave empty to use the runtime preset" aria-describedby="np-build-help" className="font-mono" />
                  <Hint id="np-build-help">Prepares the app before it starts, if it needs that.</Hint>
                </div>
                {runtime === "static" ? (
                  <div>
                    <Label htmlFor="np-out">Output directory</Label>
                    <Input id="np-out" value={outputDir} onChange={(e) => edit({ outputDir: e.target.value })} placeholder="dist" aria-describedby="np-out-help" className="font-mono" />
                    <Hint id="np-out-help">The folder the build writes your site into.</Hint>
                  </div>
                ) : null}

                <div className="sm:col-span-2">
                  <label
                    htmlFor="np-adopt"
                    className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md bg-[var(--ds-gray-100)] px-3 py-2.5"
                  >
                    <input
                      id="np-adopt"
                      type="checkbox"
                      className="mt-1 size-4 shrink-0"
                      checked={adopted}
                      onChange={(e) => setAdopted(e.target.checked)}
                      aria-describedby="np-adopt-note"
                    />
                    <span className="min-w-0">
                      <span className="block font-medium">Start with automatic deploys off</span>
                      <span className="block text-label text-muted-foreground">
                        For a repository you already run here by hand. Egg does not take over or stop that copy.
                      </span>
                    </span>
                  </label>
                  <p id="np-adopt-note" className="mt-1.5 text-label text-muted-foreground">
                    {adopted
                      ? "The first deploy is manual, and automatic deploys start only after you confirm that first deploy works. Egg changes nothing it did not create, so stop your old process yourself if it holds the port."
                      : source.sourceProvider === "github" && source.installationId !== null
                        ? "Tick this if you already run this repository here by hand. Otherwise automatic deploys stay on."
                        : source.sourceProvider === "bitbucket"
                          ? "Tick this if you already run this repository here by hand. Automatic push deployments stay off until you set up the Bitbucket webhook in the project’s settings."
                          : "Tick this if you already run this repository here by hand. This source uses manual deployments or a deploy hook; automatic push deployments are off."}
                  </p>
                </div>

                {canChooseBuild ? (
                  <div className="sm:col-span-2">
                    <BuildLocationChoice
                      name="np-build-location"
                      legend="How should Egg build it?"
                      showLegend
                      value={buildLocation}
                      onChange={setBuildLocation}
                      describedBy="np-build-note"
                    />
                    <p id="np-build-note" className="mt-1.5 text-label text-muted-foreground">
                      {buildsOnGithub
                        ? "Next you make the build credentials and add the workflow file. The first build runs after that."
                        : "Egg builds on your container and deploys when the build finishes."}
                    </p>
                  </div>
                ) : null}
              </div>
            </AdvancedSection>
          </div>
        </fieldset>
      </div>

      <div className="mt-5">
        <div role="status" aria-live="polite" className="empty:hidden">
          {check.status === "checking" ? (
            <p className="text-label text-muted-foreground">Checking that nothing on your server is in the way…</p>
          ) : check.status === "error" ? (
            <p className="text-label text-muted-foreground">
              Could not check this container just now: {check.message.replace(/\.$/, "")}. The deploy
              checks again before it changes anything.
            </p>
          ) : null}
        </div>
        {check.status === "ok" ? (
          <div data-tour={check.conflicts.length > 0 ? "container-conflicts" : undefined}>
            <ProjectConflicts conflicts={check.conflicts} className="mt-3" />
          </div>
        ) : null}
        {blocking.length > 0 ? (
          <Alert tone="error" role="alert" className="mt-3">
            <p id="np-blocked">
              Deploy is turned off because {blocking.length === 1 ? "one thing" : `${blocking.length} things`} on
              this container {blocking.length === 1 ? "is" : "are"} in the way. Egg will not stop or
              change {blocking.length === 1 ? "it" : "them"} for you. Fix {blocking.length === 1 ? "it" : "them"}{" "}
              on your container, or change the project name, server or port (under Advanced).
            </p>
            {canImport ? (
              <div className="mt-3">
                <p>
                  Is this the app you want to move into Egg? Create the project without deploying, and Egg guides you
                  through the move. Your app keeps running until the last step.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  className="mt-2 whitespace-normal max-sm:h-auto max-sm:min-h-10 max-sm:py-2"
                  onClick={() => void submit(true)}
                  loading={busy}
                  disabled={!serverId || whyDisabled !== null}
                >
                  Create and import the running app
                </Button>
              </div>
            ) : null}
            <p className="mt-1.5">
              <Link href="/container" target="_blank" rel="noopener" className="touch-target link inline-flex min-h-10 items-center">
                Open container status<span className="sr-only"> (opens in a new tab)</span>
              </Link>
            </p>
          </Alert>
        ) : null}
      </div>

      {error ? (
        <Alert tone="error" role="alert" className="mt-4">
          {error}
        </Alert>
      ) : null}
      {created && !busy ? (
        <p className="mt-2 text-label text-muted-foreground">
          The project now exists, so change its settings on its{" "}
          <Link href={`/projects/${created.slug}/settings`} className="link">
            settings page
          </Link>
          .
        </p>
      ) : null}

      {startMissing ? (
        <p className="mt-4 text-label text-muted-foreground">
          Egg does not know how to start this app. Add a start command under Advanced, or the deploy will fail.
        </p>
      ) : null}
      {buildsOnGithub ? (
        <p id="np-next-step" className="mt-4 text-label text-muted-foreground">
          GitHub will build this app, so there is one short setup step next. To build on your server instead, open
          Advanced.
        </p>
      ) : null}
      <div role="status" aria-live={detecting ? "off" : "polite"} className="empty:hidden">
        {whyDisabled ? (
          <p id="np-why" className="mt-4 text-label text-muted-foreground">
            {whyDisabled}
          </p>
        ) : null}
      </div>

      <Button
        data-tour="deploy"
        className="mt-3 h-10 w-full"
        onClick={() => void submit()}
        loading={busy}
        disabled={!serverId || whyDisabled !== null || blocking.length > 0}
        aria-describedby={
          [whyDisabled ? "np-why" : null, blocking.length > 0 ? "np-blocked" : null, buildsOnGithub ? "np-next-step" : null]
            .filter(Boolean)
            .join(" ") || undefined
        }
      >
        {buildsOnGithub ? (busy ? "Creating project…" : "Create and set up builds") : busy ? "Starting deployment…" : "Deploy"}
      </Button>
      <Button
        type="button"
        variant="ghost"
        onClick={onBack}
        className="mt-2 h-10 w-full text-label text-muted-foreground hover:text-foreground"
      >
        Import a different Git repository
      </Button>
    </section>
  );
}

/** Five rows the size of the real ones, so the list does not jump when it arrives. */
function RepoSkeleton() {
  return (
    <LoadingRegion label="Loading repositories…">
      <SkeletonCard>
        <div className="hairline-y">
          {Array.from({ length: 5 }, (_, i) => (
            <SkeletonRow key={i}>
              <SkeletonCircle size={20} />
              <SkeletonText size="body" width={skeletonWidth(i)} className="min-w-0 flex-1" />
              <Skeleton className="h-8 w-20 max-sm:h-10" />
            </SkeletonRow>
          ))}
        </div>
      </SkeletonCard>
    </LoadingRegion>
  );
}

function GithubRepos({
  installationId,
  query,
  onPick,
}: {
  installationId: number;
  query: string;
  onPick: (repo: Repo) => void;
}) {
  const [repos, setRepos] = useState<Repo[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function loadRepositories() {
      try {
        const { repos: loadedRepositories } = await api<{ repos: Repo[] }>(
          `/api/github/repos?installation=${installationId}`,
        );
        if (!cancelled) setRepos(loadedRepositories);
      } catch (error) {
        if (!cancelled) {
          setError(error instanceof Error ? error.message : "Could not load repositories");
        }
      }
    }
    void loadRepositories();
    return () => {
      cancelled = true;
    };
  }, [installationId]);

  if (error) {
    return (
      <Alert tone="error" role="alert">
        {error}{" "}
        <a href="/api/github/connect" className="link">Connect GitHub again</a>
      </Alert>
    );
  }
  if (!repos) return <RepoSkeleton />;

  const q = query.trim().toLowerCase();
  const list = q ? repos.filter((r) => r.fullName.toLowerCase().includes(q)) : repos;

  if (list.length === 0) {
    return (
      <div className="rounded-lg bg-card px-4 shadow-border-small">
        <EmptyState
          size="compact"
          icon={<GithubLogoIcon />}
          title={
            repos.length === 0
              ? "No repositories shared with the app yet."
              : `No repositories match “${query}”.`
          }
        />
      </div>
    );
  }

  return (
    <ul className="hairline-y overflow-hidden rounded-lg bg-card shadow-border-small">
      {list.map((r) => (
        <li
          key={r.id}
          className="flex min-h-12 items-center justify-between gap-3 px-4 py-3 transition-colors duration-(--dur-fast) hover:bg-[var(--ds-gray-alpha-100)]"
        >
          <p className="flex min-w-0 items-center gap-3">
            <GithubLogoIcon aria-hidden="true" className="size-5 shrink-0" />
            <span className="truncate font-medium tracking-[-0.02em]">{r.fullName}</span>
            {r.private ? (
              <Badge variant="outline" className="text-muted-foreground">
                Private
              </Badge>
            ) : null}
          </p>
          <Button size="sm" onClick={() => onPick(r)} className="px-3">
            Import
            <span className="sr-only"> {r.fullName}</span>
          </Button>
        </li>
      ))}
    </ul>
  );
}

export function NewProjectFlow({
  servers,
  github,
  defaultBranch = "main",
  startWithImage = false,
}: {
  servers: Server[];
  github: GithubState;
  /** From Settings > Deploys: the production branch pre-filled for a repository URL. */
  defaultBranch?: string;
  /** Open on "Run a container image" instead of the repository list. */
  startWithImage?: boolean;
}) {
  const [source, setSource] = useState<Source | null>(null);
  const [imageApp, setImageApp] = useState(startWithImage);
  const [installation, setInstallation] = useState<number | null>(github.installations[0]?.id ?? null);
  const [query, setQuery] = useState("");
  const [url, setUrl] = useState("");
  const [provider, setProvider] = useState<SourceProvider>("github");
  const [urlError, setUrlError] = useState<string | null>(null);
  const [returned, setReturned] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  /** Counts finished projects, so the next visit starts with empty forms. */
  const [visit, setVisit] = useState(0);
  // This page is kept after a project is made: coming back must offer a new one, not the last one.
  const leaving = useResetAfterLeaving(() => {
    setSource(null);
    setImageApp(startWithImage);
    setUrl("");
    setQuery("");
    setReturned(false);
    setVisit((n) => n + 1);
  });

  // Coming back from the configure step: focus the title, not the void.
  useEffect(() => {
    if (!source && !imageApp && returned) headingRef.current?.focus({ preventScroll: true });
  }, [source, imageApp, returned]);

  if (imageApp) {
    return (
      <NewImageApp
        key={visit}
        servers={servers}
        onDone={leaving}
        onBack={() => {
          setReturned(true);
          setImageApp(false);
        }}
      />
    );
  }

  if (source) {
    return (
      <Configure
        key={visit}
        source={source}
        servers={servers}
        onDone={leaving}
        onBack={() => {
          setReturned(true);
          setSource(null);
        }}
      />
    );
  }

  function useUrl(e: React.FormEvent) {
    e.preventDefault();
    let normalized: string;
    try { normalized = repositoryUrl(provider, url); } catch (e) {
      setUrlError(e instanceof Error ? e.message : "Enter a repository URL.");
      return;
    }
    setUrlError(null);
    setSource({
      repoUrl: normalized,
      repoFullName: provider === "github" ? null : new URL(normalized).pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, ""),
      installationId: null,
      branch: defaultBranch,
      sourceProvider: provider,
      providerConnectionId: null,
    });
  }

  const hasInstall = github.configured && github.installations.length > 0 && installation;
  // Whether there is a list or a connect card above the URL field, so its label can say "Or".
  const hasPicker = provider !== "generic" && !(provider === "github" && !github.configured);

  return (
    <div className="motion-enter mx-auto w-full max-w-[720px]">
      <h1
        ref={headingRef}
        tabIndex={-1}
        className="text-[32px] leading-10 font-semibold tracking-[-0.03em] focus:outline-none focus-visible:outline-none"
      >
        Let&apos;s build something new
      </h1>
      <p className="mt-2 text-muted-foreground">
        Pick the repository (your project&apos;s code) and Egg builds it and runs it on your Nest server.
      </p>

      {github.notice ? (
        <Alert tone="info" role="status" className="mt-4">
          {github.notice}
        </Alert>
      ) : null}

      <section aria-labelledby="import-heading" className="mt-8">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 id="import-heading" className="text-title-2">
            Choose a repository
          </h2>
          <div className="flex items-center gap-2 max-sm:w-full">
            <label htmlFor="source-provider" className="shrink-0 text-label text-muted-foreground">
              Code is on
            </label>
            <NativeSelect id="source-provider" className="w-44 max-sm:flex-1" value={provider} onChange={(e) => { setProvider(e.target.value as SourceProvider); setUrl(""); setUrlError(null); }}>
              {SOURCE_PROVIDERS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
            </NativeSelect>
          </div>
        </div>

        {provider !== "github" && provider !== "generic" ? <ProviderConnections key={provider} provider={provider} onPick={(r, connectionId) => setSource({ repoUrl: r.cloneUrl, repoFullName: r.fullName, installationId: null, branch: r.defaultBranch, sourceProvider: provider, providerConnectionId: connectionId })} /> : provider === "generic" ? null : hasInstall ? (
          <div data-tour="repo-source" data-tour-state="installed">
            <div className="mb-3 flex flex-wrap items-center gap-2">
              {github.installations.length > 1 ? (
                <>
                  <label htmlFor="gh-install" className="sr-only">
                    GitHub account
                  </label>
                  <NativeSelect
                    id="gh-install"
                    value={installation}
                    onChange={(e) => setInstallation(Number(e.target.value))}
                    className="w-56 max-w-full max-sm:w-full"
                  >
                    {github.installations.map((i) => (
                      <option key={i.id} value={i.id}>
                        {i.account}
                      </option>
                    ))}
                  </NativeSelect>
                </>
              ) : null}
              <div className="relative min-w-[200px] flex-1 max-sm:basis-full">
                <MagnifyingGlassIcon
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  type="search"
                  aria-label="Search repositories"
                  placeholder="Search repositories…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  className="pl-9"
                />
              </div>
            </div>
            <GithubRepos
              key={installation}
              installationId={installation}
              query={query}
              onPick={(r) =>
                setSource({
                  repoUrl: `https://github.com/${r.fullName}`,
                  repoFullName: r.fullName,
                  installationId: installation,
                  branch: r.defaultBranch,
                  sourceProvider: "github",
                  providerConnectionId: null,
                })
              }
            />
            {github.installUrl ? (
              <p className="mt-3 text-label text-muted-foreground">
                Not in the list?{" "}
                <a href={github.installUrl} className="link inline-flex items-center max-sm:min-h-10">
                  Add another account or repository
                </a>
              </p>
            ) : null}
          </div>
        ) : github.configured ? (
          <div
            data-tour="repo-source"
            data-tour-state="not-installed"
            className="rounded-lg bg-card p-5 shadow-border-small"
          >
            <p className="font-medium tracking-[-0.02em]">Connect GitHub</p>
            <p className="mt-1 text-muted-foreground">
              Install the Egg GitHub App to pick repositories, deploy private ones, and deploy on every push.
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              {github.installUrl ? (
                <Button className="px-3" render={<a href={github.installUrl} />}>
                  <GithubLogoIcon aria-hidden="true" />
                  Install the GitHub App
                </Button>
              ) : null}
              <Button variant="outline" className="px-3" render={<a href="/api/github/connect" />}>
                I already installed it
              </Button>
            </div>
          </div>
        ) : null}

        <form
          onSubmit={useUrl}
          {...(github.configured ? {} : { "data-tour": "repo-source", "data-tour-state": "not-configured" })}
          className={hasPicker ? "mt-6 border-t pt-5" : "rounded-lg bg-card p-5 shadow-border-small"}
        >
          <label htmlFor="repo-url" className="font-medium tracking-[-0.02em]">
            {hasPicker ? "Or paste a public repository URL" : "Paste a public repository URL"}
          </label>
          <div className="mt-2 flex flex-wrap gap-2">
            <Input
              id="repo-url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={SOURCE_PROVIDERS.find((p) => p.value === provider)?.example}
              aria-invalid={Boolean(urlError)}
              aria-describedby={urlError ? "repo-url-error repo-url-help" : "repo-url-help"}
              autoComplete="off"
              spellCheck={false}
              className="min-w-0 flex-1 basis-[240px] font-mono"
            />
            <Button type="submit" className="px-3" disabled={!url.trim()}>
              <GitBranchIcon aria-hidden="true" />
              Continue
            </Button>
          </div>
          {urlError ? (
            <p id="repo-url-error" role="alert" className="mt-2 text-label text-destructive">
              {urlError}
            </p>
          ) : null}
          <p id="repo-url-help" className="mt-2 text-label text-muted-foreground">
            {provider === "generic"
              ? "Public HTTPS addresses only, with no password in them. You deploy by hand, or set up a deploy hook (a link that starts a deploy)."
              : provider !== "github"
                ? "Private repositories need a connection above. Deploying on every push also needs a webhook (a message your Git host sends to Egg)."
                : "No account needed, but new pushes will not deploy by themselves."}
          </p>
          {provider === "github" ? (
            <p className="mt-2 text-label text-muted-foreground">
              Bots work too.{" "}
              <Link href="/docs/bots-discordjs" className="link max-sm:min-h-10">
                Guides for Discord, Slack and Telegram bots
              </Link>
            </p>
          ) : null}
        </form>
        {provider === "github" && !github.configured ? (
          <p className="mt-3 text-label text-muted-foreground">
            There is no list of your repositories yet, because whoever runs this Egg has not set up GitHub.{" "}
            <Link href="/docs/github" className="link max-sm:min-h-10">
              How GitHub setup works
            </Link>
          </p>
        ) : null}
      </section>

      <section aria-labelledby="image-choice-heading" className="mt-8 border-t pt-6">
        <h2 id="image-choice-heading" className="text-title-2">
          Or run a container image
        </h2>
        <p className="mt-1 text-muted-foreground">
          No code to build? Run a ready-made image from Docker Hub, GitHub or another registry, such as nginx or an
          image your own CI builds.
        </p>
        <Button variant="outline" className="mt-3 px-3" onClick={() => setImageApp(true)}>
          <CubeIcon aria-hidden="true" />
          Run a container image
        </Button>
      </section>
    </div>
  );
}
