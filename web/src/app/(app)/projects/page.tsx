import { Suspense } from "react";
import Link from "next/link";
import { GitBranchIcon } from "@phosphor-icons/react/dist/ssr";
import { ActivityHeatmap } from "@/components/activity-heatmap";
import { FactLine, toneOf, type PixelTone } from "@/components/pixel-kit";
import { ProjectsView } from "@/components/projects-view";
import { ProjectsSkeleton } from "@/components/skeletons/projects";
import { StatusDot, StatusIndicator } from "@/components/status-dot";
import { UsageCard } from "@/components/usage-card";
import { buildHeatmap } from "@/lib/heatmap";
import { requireUser } from "@/server/auth/current";
import { accountDailyActivity } from "@/server/heatmap";
import { alertOverview } from "@/server/notify";
import { deploymentViews, projectViews, serverViews } from "@/server/queries";

export const metadata = { title: "Projects" };

function SideCard({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section
      aria-labelledby={id}
      className="overflow-hidden rounded-lg bg-card shadow-border-small"
    >
      <div className="border-b px-4 py-3">
        <h2 id={id} className="text-title-3">
          {title}
        </h2>
      </div>
      {children}
    </section>
  );
}

function resourcePressure(
  usage: NonNullable<Awaited<ReturnType<typeof serverViews>>[number]["usage"]>,
  limits: { diskPct: number; memoryPct: number; cpuPct: number }
) {
  const pressures: { label: string; text: string }[] = [];
  if (usage.diskUsedMb !== null && usage.diskTotalMb && (usage.diskUsedMb / usage.diskTotalMb) * 100 >= limits.diskPct) {
    pressures.push({
      label: "Disk",
      text: `Disk is over ${limits.diskPct}% full. Old releases and logs are the usual cause.`,
    });
  }
  if (usage.memUsedMb !== null && usage.memTotalMb && (usage.memUsedMb / usage.memTotalMb) * 100 >= limits.memoryPct) {
    pressures.push({
      label: "Memory",
      text: `Memory is over ${limits.memoryPct}% used. Apps may be restarted by the system.`,
    });
  }
  if (usage.cpuLoad !== null && usage.cpus && (usage.cpuLoad / usage.cpus) * 100 >= limits.cpuPct) {
    pressures.push({
      label: "CPU",
      text: `CPU load is over ${limits.cpuPct}% of the cores. Apps may answer slowly.`,
    });
  }
  return pressures;
}

function formatMutedUntil(timestamp: string) {
  return new Date(timestamp).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function ProjectsPage() {
  return (
    <Suspense fallback={<ProjectsSkeleton />}>
      <ProjectsContent />
    </Suspense>
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

async function ProjectsContent() {
  const user = await requireUser();
  const [projects, servers, recent, alerts, activity] = await Promise.all([
    projectViews(user.id),
    serverViews(user.id),
    deploymentViews(user.id, { limit: 5 }),
    alertOverview(user.id),
    accountDailyActivity(user.id),
  ]);
  const down = projects.filter((p) => p.monitor === "down");
  // Production only: a failed preview does not put a project on this list.
  const release = (p: (typeof projects)[number]) => (p.production ? p.production.state : p.state);
  const failing = projects.filter((p) => (release(p) === "error" || p.production?.newer === "error") && p.monitor !== "down");
  const resourceWarnings = servers[0]?.usage ? resourcePressure(servers[0].usage, alerts.limits) : [];

  const attention = down.length + failing.length + resourceWarnings.length;
  const needsAttention = attention + alerts.muted.length > 0;
  const building = projects.filter((p) => p.production?.newer === "building" || release(p) === "building" || release(p) === "queued").length;
  const tones: PixelTone[] = projects.map((p) => (p.monitor === "down" ? "error" : toneOf(release(p))));

  return (
    <div className="motion-enter space-y-6">
      <h1 className="sr-only">Projects</h1>

      {projects.length > 0 ? (
        <p className="text-body-lg">
          <FactLine tones={tones}>
            {plural(projects.length, "project", "projects")}.{" "}
            {attention > 0
              ? `${plural(attention, "item needs", "items need")} attention.`
              : "Nothing needs attention."}
            {building > 0 ? ` ${building} building.` : ""}
          </FactLine>
        </p>
      ) : null}

      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0 space-y-6">
          {/* Only shown when something is wrong, so a healthy page has nothing extra on it. */}
          {needsAttention ? (
            <section
              aria-labelledby="alerts-heading"
              className="overflow-hidden rounded-lg bg-card shadow-border-small"
            >
              <h2 id="alerts-heading" className="border-b px-4 py-3 text-title-3">
                Needs attention
              </h2>
              <ul className="hairline-y">
                {down.map((p) => (
                  <li key={`down-${p.id}`} className="px-4 py-3">
                    <StatusIndicator tone="error" label={<ProjectLink slug={p.slug} name={p.name} />} />
                    <p className="mt-0.5 text-muted-foreground">
                      {p.workloadKind === "worker" ? "Not running" : "Not answering"}{p.monitorSince ? ` since ${p.monitorSince}` : ""}.
                    </p>
                  </li>
                ))}
                {resourceWarnings.map((item) => (
                  <li key={item.label} className="px-4 py-3">
                    <StatusIndicator tone="warning" label={item.label} />
                    <p className="mt-0.5 text-muted-foreground">{item.text}</p>
                  </li>
                ))}
                {failing.map((p) => (
                  <li key={p.id} className="px-4 py-3">
                    <StatusIndicator tone="error" label={<ProjectLink slug={p.slug} name={p.name} />} />
                    <p className="mt-0.5 text-muted-foreground">
                      The latest deployment failed. Open it to see why.
                    </p>
                  </li>
                ))}
                {alerts.muted.map((p) => (
                  <li key={`muted-${p.id}`} className="px-4 py-3">
                    <StatusIndicator
                      tone="neutral"
                      label={
                        <ProjectLink slug={p.slug} name={p.name} to="settings#alerts-heading" />
                      }
                    />
                    <p className="mt-0.5 text-muted-foreground">
                      Alerts are paused
                      {p.until ? ` until ${formatMutedUntil(p.until)}` : " until you resume them"}.
                    </p>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <ProjectsView projects={projects} hasServer={servers.length > 0} />
        </div>

        <aside className="min-w-0 space-y-6" aria-label="Container and recent deployments">
          <UsageCard server={servers[0]} />
          {recent.length > 0 ? (
            <SideCard id="recent-heading" title="Recent deployments">
              <ul className="hairline-y">
                {recent.map((d) => (
                  <li
                    key={d.id}
                    className="row-focus relative px-4 py-3 transition-colors duration-(--dur-fast) hover:bg-[var(--ds-gray-alpha-100)]"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <Link
                        href={`/projects/${d.projectSlug}/deployments/${d.id}`}
                        className="min-w-0 truncate font-medium tracking-[-0.02em] after:absolute after:inset-0 after:content-['']"
                      >
                        {d.projectName}
                      </Link>
                      <StatusDot state={d.state} className="shrink-0" />
                    </div>
                    <p className="mt-0.5 truncate text-muted-foreground">
                      {d.commit ?? `${d.source} deployment`}
                    </p>
                    <p className="mt-1 flex items-center gap-1.5 text-label text-muted-foreground">
                      <GitBranchIcon aria-hidden="true" className="size-3.5 shrink-0" />
                      <span className="truncate font-mono">{d.branch}</span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular shrink-0">{d.age}</span>
                    </p>
                  </li>
                ))}
              </ul>
              <Link
                href="/deployments"
                className="touch-target block border-t px-4 py-2.5 text-label font-medium text-muted-foreground transition-colors duration-(--dur-fast) hover:text-foreground max-sm:py-3"
              >
                All deployments
              </Link>
            </SideCard>
          ) : null}
        </aside>
      </div>

      <div className="rounded-lg bg-card p-4 shadow-border-small">
        <ActivityHeatmap
          id="account-activity"
          title="Activity across your projects"
          scope="account"
          // eslint-disable-next-line react-hooks/purity -- anchor the rolling year to this server render.
          heatmap={buildHeatmap(activity, Date.now())}
          caption="Deployments and opened pull requests per UTC day, over all your projects, for the last 365 days."
        />
      </div>
    </div>
  );
}

function ProjectLink({ slug, name, to = "" }: { slug: string; name: string; to?: string }) {
  return (
    <Link
      href={`/projects/${slug}${to ? `/${to}` : ""}`}
      className="text-foreground underline-offset-4 hover:underline"
    >
      {name}
    </Link>
  );
}
