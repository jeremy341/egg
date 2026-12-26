import { Suspense } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  ArrowUpRightIcon,
  CaretRightIcon,
  GitBranchIcon,
  GitCommitIcon,
  GithubLogoIcon,
} from "@phosphor-icons/react/dist/ssr";
import { CommitLink } from "@/components/commit-link";
import { DeployButton } from "@/components/deploy-button";
import { APP_STOPPED_HINT } from "@/lib/app-stopped";
import { RollbackButton } from "@/components/rollback-button";
import { ProjectResources } from "@/components/project-resources";
import { ActivityHeatmap } from "@/components/activity-heatmap";
import { RightSizeCard } from "@/components/right-size-card";
import { PageHeader } from "@/components/page-header";
import { ServiceCard } from "@/components/service-status";
import { ProjectOverviewSkeleton } from "@/components/skeletons/project-overview";
import { StatusDot, StatusIndicator } from "@/components/status-dot";
import { Alert } from "@/components/ui/alert";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { PixelAvatar } from "@/components/ui/pixel-avatar";
import { buildHeatmap } from "@/lib/heatmap";
import type { UiState } from "@/lib/status";
import { requireUser } from "@/server/auth/current";
import { currentProblems } from "@/server/current-problems";
import { projectDailyActivity } from "@/server/heatmap";
import { deploymentViews, projectMetrics, projectRightSize, projectViews, serverViews } from "@/server/queries";
import { serverAddress } from "@/lib/site";

type Props = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Props) {
  const { slug } = await params;
  return { title: slug };
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="mb-1 text-label text-muted-foreground">{label}</dt>
      <dd className="font-medium tracking-[-0.02em]">{children}</dd>
    </div>
  );
}

const LIVE_LABEL: Record<UiState, string> = {
  ready: "Ready",
  building: "Building",
  error: "Error",
  queued: "Queued",
  canceled: "Canceled",
};

/** What the uptime monitor last saw. Same three states as the Projects list. */
const MONITOR_VIEW: Record<
  "unknown" | "up" | "down",
  { tone: "ready" | "error" | "neutral"; label: string }
> = {
  up: { tone: "ready", label: "Answering" },
  down: { tone: "error", label: "Not answering" },
  unknown: { tone: "neutral", label: "Not checked yet" },
};

const LIVE_TONE: Record<UiState, "ready" | "building" | "error" | "neutral"> = {
  ready: "ready",
  building: "building",
  error: "error",
  queued: "neutral",
  canceled: "neutral",
};

async function ProjectContent({ params }: Props) {
  const { slug } = await params;
  const user = await requireUser();
  const project = (await projectViews(user.id)).find((p) => p.slug === slug);
  if (!project) notFound();

  const [history, servers, metrics, activity, rightSize, problems] = await Promise.all([
    deploymentViews(user.id, { projectId: project.id }),
    serverViews(user.id),
    projectMetrics(user.id, project.id),
    projectDailyActivity(project.id),
    projectRightSize(user.id, project.id),
    currentProblems(user.id, project.id),
  ]);
  const server = servers.find((s) => s.id === project.serverId);

  const live = history.find((d) => d.env === "production" && d.isCurrent) ?? null;
  const latest = history[0] ?? null;
  const rollbackTarget =
    history.find(
      (d) =>
        d.env === "production" &&
        d.rawState === "ready" &&
        !d.isCurrent &&
        !d.cleanedUp
    ) ?? null;
  const branches = history.filter(
    (d, i) => history.findIndex((x) => x.branch === d.branch) === i
  );
  const address = project.domains[0];
  const worker = project.workloadKind === "worker";

  return (
    <div className="motion-enter space-y-6">
      <PageHeader
        leading={<PixelAvatar seed={slug} size={40} />}
        title={project.name}
        description={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {worker ? <span>Background worker · no public port</span> : address ? (
              <a href={`https://${address}`} target="_blank" rel="noreferrer" className="link">
                {address}
                <span className="sr-only"> (opens in a new tab)</span>
              </a>
            ) : (
              <span>
                Port <span className="font-mono">{project.listenPort ?? "not configured"}</span>
              </span>
            )}
            {/* The deployment can be Ready while the app itself is not answering, so the monitor is named here. */}
            <Link
              href={`/projects/${slug}/settings#${project.stoppedAt ? "power-heading" : "alerts-heading"}`}
              className="touch-target -my-2 inline-flex min-h-10 items-center rounded-sm underline-offset-4 hover:underline sm:min-h-6"
            >
              <span className="sr-only">{worker ? "Process monitor: " : "Uptime monitor: "}</span>
              <StatusIndicator
                tone={MONITOR_VIEW[project.monitor].tone}
                label={project.stoppedAt ? "Stopped" : `${worker ? ({ up: "Running", down: "Not running", unknown: "Not checked yet" }[project.monitor]) : MONITOR_VIEW[project.monitor].label}${
                  project.monitor === "down" && project.monitorSince ? ` since ${project.monitorSince}` : ""
                }`}
                className="text-label"
              />
              <span className="sr-only">{project.stoppedAt ? ". Start it in the settings." : ". See the alert history."}</span>
            </Link>
          </span>
        }
        actions={
          <>
            <Button
              variant="outline"
              size="icon"
              aria-label="Open repository"
              render={<a href={project.repoUrl} target="_blank" rel="noreferrer" />}
            >
              {project.repoUrl.startsWith("https://github.com/") ? <GithubLogoIcon aria-hidden="true" /> : <GitBranchIcon aria-hidden="true" />}
            </Button>
            <RollbackButton targetId={rollbackTarget?.id ?? null} targetLabel={rollbackTarget?.commit ?? rollbackTarget?.sha?.slice(0, 7)} projectSlug={slug} disabledReason={project.stoppedAt ? APP_STOPPED_HINT : undefined} />
            <DeployButton
              projectId={project.id}
              projectSlug={slug}
              label={live ? "Redeploy" : "Deploy"}
              variant={address ? "outline" : "default"}
              disabledReason={project.stoppedAt ? APP_STOPPED_HINT : undefined}
            />
            {!worker && address ? (
              <Button
                className="px-3"
                render={<a href={`https://${address}`} target="_blank" rel="noreferrer" />}
              >
                Visit
                <ArrowUpRightIcon aria-hidden="true" />
                <span className="sr-only">(opens in a new tab)</span>
              </Button>
            ) : null}
          </>
        }
      />
      {problems.length > 0 ? (
        <section
          aria-labelledby="problems-heading"
          className="overflow-hidden rounded-lg bg-card shadow-border-small"
        >
          <div className="border-b px-4 py-3">
            <h2 id="problems-heading" className="text-title-3">
              Current problems
            </h2>
          </div>
          <ul className="divide-y">
            {problems.map((p) => (
              <li key={p.kind} className="px-4 py-3 text-[13px]">
                <p className="font-medium">{p.title}</p>
                <p className="text-muted-foreground">{p.detail}</p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {latest?.state === "error" ? (
        <Alert tone="error" role="status">
          The latest deployment failed
          {live ? worker ? ", and the previous worker release is still running" : ", and the previous release is still serving traffic" : ""}.{" "}
          <Link href={`/projects/${slug}/deployments/${latest.id}`} className="link font-medium">
            See the log
          </Link>
          .
        </Alert>
      ) : null}

      <section
        aria-labelledby="production-heading"
        className="overflow-hidden rounded-lg bg-card shadow-border-small"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
          <h2 id="production-heading" className="text-title-3">
            Production deployment
          </h2>
          {live ? (
            <StatusIndicator
              tone={LIVE_TONE[live.state]}
              pending={live.state === "building" || live.state === "queued"}
              label={LIVE_LABEL[live.state]}
            />
          ) : null}
        </div>

        {live ? (
          <div className="p-4">
            <p className="text-body-lg font-medium tracking-[-0.02em]">
              {live.commit ?? `${live.source} deployment`}
            </p>
            <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-label text-muted-foreground">
              <Avatar size="sm">
                <AvatarFallback className="text-[10px] uppercase">
                  {(live.author ?? "?").slice(0, 2)}
                </AvatarFallback>
              </Avatar>
              <span>
                Deployed <span className="tabular">{live.age}</span>
                {live.author ? ` by ${live.author}` : ""}
              </span>
            </p>
            <dl className="mt-4 flex flex-wrap gap-x-8 gap-y-3 border-t pt-4">
              <Field label="Branch">
                <span className="inline-flex items-center gap-1.5 font-mono text-[13px] font-normal">
                  <GitBranchIcon aria-hidden="true" className="size-4 shrink-0" />
                  {live.branch}
                </span>
              </Field>
              <Field label="Commit">
                <span className="inline-flex items-center gap-1.5">
                  <GitCommitIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                  <CommitLink repo={live.repo} sha={live.sha} className="font-mono text-[13px] font-normal" />
                </span>
              </Field>
              <Field label="Deployment">
                <Link
                  href={`/projects/${slug}/deployments/${live.id}`}
                  className="link font-mono text-[13px] font-normal"
                >
                  {live.id.slice(0, 8)}
                </Link>
              </Field>
              {worker || address ? null : (
                <Field label="Address">
                  <span className="font-normal text-muted-foreground">
                    Port <span className="font-mono">{project.listenPort ?? "not configured"}</span>.{" "}
                    <Link href="/domains" className="link">
                      Add a domain
                    </Link>
                  </span>
                </Field>
              )}
            </dl>
          </div>
        ) : (
          <div className="px-4 py-10 text-center">
            <p className="font-medium">Nothing is live yet</p>
            <p className="mx-auto mt-1 max-w-[46ch] text-muted-foreground">
              Press Deploy and Egg builds{" "}
              <span className="font-mono text-[13px]">{project.branch}</span> and starts it on{" "}
              {serverAddress({ host: project.serverHost, nestUsername: project.nestUsername })}. The build log opens as it runs.
            </p>
          </div>
        )}

        <details className="disclosure border-t">
          <summary className="items-center gap-2 px-4 py-3 font-medium tracking-[-0.02em] select-none">
            <CaretRightIcon aria-hidden="true" className="disclosure-caret size-4" />
            Runtime settings
          </summary>
          <dl className="grid gap-4 px-4 pb-4 sm:grid-cols-4">
            <Field label="Runtime">{project.runtime}</Field>
            <Field label="Start command">
              <code className="font-mono text-[13px] font-normal">
                {project.startCommand ?? "default"}
              </code>
            </Field>
            <Field label={worker ? "Workload" : "Port"}>
              <span className="tabular font-mono text-[13px] font-normal">{worker ? "Background worker" : project.listenPort ?? "not configured"}</span>
            </Field>
            <Field label="Branch">
              <span className="font-mono text-[13px] font-normal">{project.branch}</span>
            </Field>
          </dl>
        </details>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t bg-background-subtle px-4 py-3 text-muted-foreground">
          <p>
            {project.autoDeploy ? (
              <>
                Pushes to{" "}
                <code className="font-mono text-[13px] text-foreground">{project.branch}</code>{" "}
                deploy automatically.
              </>
            ) : (
              "Automatic deploys are off for this project."
            )}
          </p>
          <Button
            variant="outline"
            className="px-3"
            render={<Link href={`/projects/${slug}/deployments`} />}
          >
            Deployments
          </Button>
        </div>
      </section>

      {live ? <ServiceCard projectId={project.id} workloadKind={project.workloadKind} stopped={Boolean(project.stoppedAt)} /> : null}
      {live ? <ProjectResources points={metrics} /> : null}
      {live ? <RightSizeCard suggestion={rightSize} /> : null}

      <div className="grid gap-4 md:grid-cols-2">
        <section aria-labelledby="domains-heading" className="h-full rounded-lg bg-card p-4 shadow-border-small">
          <h2 id="domains-heading" className="mb-3 text-title-3">
            Domains
          </h2>
          {worker ? <p className="text-muted-foreground">Background workers do not expose a public port or need a domain.</p> : project.domains.length === 0 ? (
            <p className="text-muted-foreground">
              None yet. Map a domain to port{" "}
              <span className="font-mono text-[13px]">{project.listenPort ?? "not configured"}</span> in the Nest
              dashboard, then{" "}
              <Link href="/domains" className="link">
                record it here
              </Link>
              .
            </p>
          ) : (
            <ul className="space-y-1.5">
              {project.domains.map((d) => (
                <li key={d} className="truncate">
                  {d}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-labelledby="container-heading" className="h-full rounded-lg bg-card p-4 shadow-border-small">
          <h2 id="container-heading" className="mb-3 text-title-3">
            Container
          </h2>
          {server?.usage ? (
            <dl className="space-y-2">
              {server.usage.cpuLoad !== null && server.usage.cpus ? (
                <div className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">CPU load</dt>
                  <dd className="tabular font-mono text-[13px]">
                    {server.usage.cpuLoad.toFixed(2)} / {server.usage.cpus}
                  </dd>
                </div>
              ) : null}
              {server.usage.memUsedMb !== null && server.usage.memTotalMb ? (
                <div className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">Memory</dt>
                  <dd className="tabular font-mono text-[13px]">
                    {(server.usage.memUsedMb / 1024).toFixed(1)} /{" "}
                    {(server.usage.memTotalMb / 1024).toFixed(1)} GB
                  </dd>
                </div>
              ) : null}
              {server.usage.diskUsedMb !== null && server.usage.diskTotalMb ? (
                <div className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">Disk</dt>
                  <dd className="tabular font-mono text-[13px]">
                    {(server.usage.diskUsedMb / 1024).toFixed(1)} /{" "}
                    {(server.usage.diskTotalMb / 1024).toFixed(1)} GB
                  </dd>
                </div>
              ) : null}
            </dl>
          ) : (
            <p className="text-muted-foreground">Not checked yet.</p>
          )}
        </section>
      </div>

      <div className="rounded-lg bg-card p-4 shadow-border-small">
        <ActivityHeatmap
          id="project-activity"
          title="Activity"
          scope="project"
          // eslint-disable-next-line react-hooks/purity -- anchor the rolling year to this server render.
          heatmap={buildHeatmap(activity, Date.now())}
          caption="Deployments and opened pull requests per UTC day, over the last 365 days. Pull requests are counted from the day this feature started recording them."
        />
      </div>

      <section aria-labelledby="branches-heading">
        <h2 id="branches-heading" className="mb-3 text-title-3">
          Active branches
        </h2>
        {branches.length === 0 ? (
          <div className="rounded-lg bg-card px-4 shadow-border-small">
            <EmptyState
              size="compact"
              icon={<GitBranchIcon />}
              title="Branches appear here after their first deployment."
            />
          </div>
        ) : (
          <ul className="hairline-y overflow-hidden rounded-lg bg-card shadow-border-small">
            {branches.map((d) => (
              <li
                key={d.branch}
                className="row-focus relative flex items-center gap-3 px-4 py-3 transition-colors duration-(--dur-fast) hover:bg-[var(--ds-gray-alpha-100)]"
              >
                <GitBranchIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                <Link
                  href={`/projects/${slug}/deployments/${d.id}`}
                  className="min-w-0 flex-1 truncate font-mono text-[13px] after:absolute after:inset-0 after:content-['']"
                >
                  {d.branch}
                </Link>
                <StatusDot state={d.state} showLabel={d.state !== "ready"} />
                <span className="hidden font-mono text-[13px] text-muted-foreground sm:inline-flex">
                  {d.sha ? <CommitLink repo={d.repo} sha={d.sha} /> : d.id.slice(0, 7)}
                </span>
                <span className="tabular shrink-0 text-muted-foreground">{d.age}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

export default function ProjectPage({ params }: Props) {
  return (
    <Suspense fallback={<ProjectOverviewSkeleton />}>
      <ProjectContent params={params} />
    </Suspense>
  );
}
