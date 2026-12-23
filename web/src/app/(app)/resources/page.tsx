import { Suspense } from "react";
import Link from "next/link";
import { CaretRightIcon, HardDrivesIcon } from "@phosphor-icons/react/dist/ssr";
import { PageHeader } from "@/components/page-header";
import { FactLine } from "@/components/pixel-kit";
import { ResourceChart } from "@/components/resource-chart";
import { ResourceTrend } from "@/components/resource-trend";
import { ResourcesSkeleton } from "@/components/skeletons/resources";
import { DocsLink } from "@/components/settings-ui";
import { StatusIndicator } from "@/components/status-dot";
import { buttonVariants } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { requireUser } from "@/server/auth/current";
import { projectResources, serverViews, usageHistory } from "@/server/queries";
import { cn } from "@/lib/utils";
import { METRIC_RANGES, metricRange, metricRangeHours, parseMetricRange } from "@/lib/metric-range";
import { serverAddress } from "@/lib/site";

export const metadata = { title: "Resources" };

type Props = { searchParams: Promise<{ range?: string; server?: string }> };

const RANGES = METRIC_RANGES;

export default function ResourcesPage({ searchParams }: Props) {
  return (
    <Suspense fallback={<ResourcesSkeleton />}>
      <ResourcesContent searchParams={searchParams} />
    </Suspense>
  );
}

/** A native disclosure for the rarely read explanations of a group. */
function Advanced({ label = "Advanced", children }: { label?: string; children: React.ReactNode }) {
  return (
    <details className="disclosure">
      <summary className="touch-target -mx-1 w-fit items-center gap-1.5 rounded-sm px-1 py-1.5 text-label font-medium max-sm:min-h-10">
        <CaretRightIcon aria-hidden="true" className="disclosure-caret size-4" />
        {label}
      </summary>
      <div className="mt-3 max-w-[68ch] space-y-2 text-label text-muted-foreground">{children}</div>
    </details>
  );
}

const gb = (mb: number) => (mb / 1024).toFixed(1);

async function ResourcesContent({ searchParams }: Props) {
  const user = await requireUser();
  const { range: rawRange, server: serverId } = await searchParams;
  const range = metricRange(parseMetricRange(rawRange));
  const servers = await serverViews(user.id);
  const server = servers.find((s) => s.id === serverId) ?? servers[0];

  if (!server) {
    return (
      <div className="motion-enter">
        <PageHeader title="Resources" description="CPU, memory and disk of your Nest container." />
        <EmptyState
          icon={<HardDrivesIcon />}
          title="Connect a server first"
          description="Once a server is connected, its CPU, memory and disk show here."
          action={
            <Link href="/connect" className={cn(buttonVariants({ variant: "default" }), "px-3")}>
              Connect a server
            </Link>
          }
        />
      </div>
    );
  }

  const [history, allProjects] = await Promise.all([
    usageHistory(user.id, server.id, metricRangeHours(range.value)),
    projectResources(user.id, metricRangeHours(range.value), range.value),
  ]);
  const projects = allProjects.filter((p) => p.serverId === server.id);
  const u = server.usage;
  const meters: { label: string; pct: number }[] = [];
  if (u && u.cpuLoad !== null && u.cpus) meters.push({ label: "CPU", pct: (u.cpuLoad / u.cpus) * 100 });
  if (u && u.memUsedMb !== null && u.memTotalMb)
    meters.push({ label: "Memory", pct: (u.memUsedMb / u.memTotalMb) * 100 });
  if (u && u.diskUsedMb !== null && u.diskTotalMb)
    meters.push({ label: "Disk", pct: (u.diskUsedMb / u.diskTotalMb) * 100 });
  const busiest = [...meters].sort((a, b) => b.pct - a.pct)[0];
  const href = (r: string, s = server.id) => `/resources?range=${r}${servers.length > 1 ? `&server=${s}` : ""}`;

  return (
    <div className="motion-enter space-y-6">
      <PageHeader
        className="max-sm:gap-y-0"
        title="Resources"
        description={
          busiest ? (
            <>
              <FactLine>
                {busiest.label} is the busiest, at {Math.round(busiest.pct)}%.
              </FactLine>
              <span className="mt-0.5 block">{serverAddress(server)}</span>
            </>
          ) : (
            `CPU, memory and disk of ${serverAddress(server)}.`
          )
        }
        actions={<DocsLink href="/docs/monitoring" topic="monitoring" className="max-sm:hidden" />}
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <nav aria-label="Time range" className="shadow-border-base inline-flex gap-0.5 rounded-md bg-background p-0.5">
          {RANGES.map((r) => (
            <Link
              key={r.value}
              href={href(r.value)}
              aria-current={r.value === range.value ? "true" : undefined}
              className={cn(
                "touch-target transition-colors duration-(--dur-fast) ease-snappy inline-flex h-7 items-center rounded-[4px] px-3 text-[13px] font-medium tracking-[-0.02em] max-sm:h-10",
                r.value === range.value
                  ? "bg-[var(--ds-gray-200)] text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              Last {r.label}
            </Link>
          ))}
        </nav>
        {servers.length > 1 ? (
          <nav aria-label="Server" className="flex flex-wrap gap-1.5">
            {servers.map((s) => (
              <Link
                key={s.id}
                href={href(range.value, s.id)}
                aria-current={s.id === server.id ? "true" : undefined}
                className={cn(
                  "touch-target transition-colors duration-(--dur-fast) ease-snappy inline-flex h-7 items-center rounded-md px-2.5 text-[13px] font-medium max-sm:h-10",
                  s.id === server.id ? "shadow-border-base bg-background" : "text-muted-foreground hover:text-foreground"
                )}
              >
                {s.nestUsername}
              </Link>
            ))}
          </nav>
        ) : null}
      </div>

      <section aria-labelledby="container-now" className="space-y-3">
      <h2 id="container-now" className="text-sm font-medium">
        Container
      </h2>
      <div className="grid gap-4 lg:grid-cols-3">
        <ResourceChart
          title="CPU load"
          now={u?.cpuLoad !== null && u?.cpus ? `${u.cpuLoad!.toFixed(2)} / ${u.cpus}` : null}
          detail={u?.cpus ? `${u.cpus} vCPU, 1 minute load average` : "1 minute load average"}
          points={history.map((p) => ({ at: p.at, value: p.cpu }))}
          rangeLabel={range.label}
        />
        <ResourceChart
          title="Memory"
          now={u?.memUsedMb !== null && u?.memTotalMb ? `${gb(u.memUsedMb!)} / ${gb(u.memTotalMb)} GB` : null}
          detail={u?.memTotalMb ? `${gb(u.memTotalMb)} GB total` : undefined}
          points={history.map((p) => ({ at: p.at, value: p.mem }))}
          rangeLabel={range.label}
        />
        <ResourceChart
          title="Disk"
          now={u?.diskUsedMb !== null && u?.diskTotalMb ? `${gb(u.diskUsedMb!)} / ${gb(u.diskTotalMb)} GB` : null}
          detail={u?.diskTotalMb ? `${gb(u.diskTotalMb)} GB total` : undefined}
          points={history.map((p) => ({ at: p.at, value: p.disk }))}
          rangeLabel={range.label}
        />
      </div>
      </section>

      <section aria-labelledby="by-project" className="space-y-3">
      <div>
        <h2 id="by-project" className="text-sm font-medium">
          By project
        </h2>
        <p className="mt-0.5 text-label text-muted-foreground">
          Each service on its own over the last {range.label}.
        </p>
      </div>
      <div className="overflow-hidden rounded-lg bg-card shadow-border-small">
        {projects.length === 0 ? (
          <p className="px-4 py-5 text-muted-foreground">No projects on this server yet.</p>
        ) : (
          <>
          <ul className="divide-y sm:hidden">
            {projects.map((p) => {
              const peak = p.memPeak ?? 0;
              return (
                <li key={p.id} className="px-4 py-3">
                  <div className="flex items-center gap-2">
                    <Link
                      href={`/projects/${p.slug}`}
                      className="-my-2 inline-flex min-h-10 min-w-0 items-center truncate pointer-coarse:min-h-11 font-medium text-foreground underline-offset-4 hover:underline"
                    >
                      {p.name}
                    </Link>
                    {p.monitor === "down" ? <StatusIndicator tone="error" label="Down" /> : null}
                  </div>
                  {p.memNow === null && p.cpuNow === null ? (
                    <p className="mt-1 text-label text-muted-foreground">No readings yet. They appear after a few checks.</p>
                  ) : (
                  <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
                    <dt className="text-label text-muted-foreground">Memory</dt>
                    <dd className="tabular font-mono text-[13px]">
                      {p.memNow !== null ? (
                        <>
                          {p.memNow.toFixed(0)} MB
                          <span className="text-muted-foreground"> / peak {(p.memPeak ?? 0).toFixed(0)}</span>
                        </>
                      ) : (
                        <span className="font-sans text-muted-foreground">No readings</span>
                      )}
                    </dd>
                    <dt className="text-label text-muted-foreground">CPU</dt>
                    <dd className="tabular font-mono text-[13px]">
                      {p.cpuNow !== null ? (
                        <>
                          {p.cpuNow.toFixed(1)}%
                          <span className="text-muted-foreground"> / peak {(p.cpuPeak ?? 0).toFixed(1)}</span>
                        </>
                      ) : (
                        <span className="font-sans text-muted-foreground">No readings</span>
                      )}
                    </dd>
                    <dt className="text-label text-muted-foreground">Restarts</dt>
                    <dd className="tabular font-mono text-[13px]">{p.restarts ?? "No reading"}</dd>
                  </dl>
                  )}
                  <ResourceTrend
                    className="mt-2"
                    points={p.points.map((x) => ({ at: x.at, value: x.memMb }))}
                    label={`${p.name} memory over the last ${range.label}, peak ${peak.toFixed(0)} megabytes`}
                  />
                </li>
              );
            })}
          </ul>
          <div className="overflow-x-auto max-sm:hidden">
            <table className="w-full min-w-[620px] border-collapse text-left">
              <thead>
                <tr className="border-b text-label text-muted-foreground">
                  <th scope="col" className="px-4 py-2.5 font-medium">
                    Project
                  </th>
                  <th scope="col" className="px-4 py-2.5 font-medium">
                    Memory
                  </th>
                  <th scope="col" className="px-4 py-2.5 font-medium">
                    CPU
                  </th>
                  <th scope="col" className="px-4 py-2.5 font-medium">
                    Restarts
                  </th>
                  <th scope="col" className="w-40 px-4 py-2.5 font-medium">
                    Memory trend
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {projects.map((p) => {
                  const peak = p.memPeak ?? 0;
                  return (
                    <tr key={p.id} className="transition-colors duration-(--dur-fast) hover:bg-[var(--ds-gray-alpha-100)]">
                      <th scope="row" className="px-4 py-3 font-normal">
                        <Link
                          href={`/projects/${p.slug}`}
                          className="font-medium text-foreground underline-offset-4 hover:underline"
                        >
                          {p.name}
                        </Link>
                        {p.monitor === "down" ? (
                          <span className="ml-2 inline-block align-middle">
                            <StatusIndicator tone="error" label="Down" />
                          </span>
                        ) : null}
                      </th>
                      {p.memNow === null && p.cpuNow === null ? (
                        <td colSpan={3} className="px-4 py-3 text-muted-foreground">
                          No readings yet. They appear after a few checks.
                        </td>
                      ) : (
                        <>
                          <td className="tabular px-4 py-3 font-mono text-[13px]">
                            {p.memNow !== null ? (
                              <>
                                {p.memNow.toFixed(0)} MB
                                <span className="text-muted-foreground"> / peak {(p.memPeak ?? 0).toFixed(0)}</span>
                              </>
                            ) : (
                              <span className="font-sans text-muted-foreground">No readings</span>
                            )}
                          </td>
                          <td className="tabular px-4 py-3 font-mono text-[13px]">
                            {p.cpuNow !== null ? (
                              <>
                                {p.cpuNow.toFixed(1)}%
                                <span className="text-muted-foreground"> / peak {(p.cpuPeak ?? 0).toFixed(1)}</span>
                              </>
                            ) : (
                              <span className="font-sans text-muted-foreground">No readings</span>
                            )}
                          </td>
                          <td className="tabular px-4 py-3 font-mono text-[13px]">{p.restarts ?? "No reading"}</td>
                        </>
                      )}
                      <td className="px-4 py-2">
                        <ResourceTrend
                          points={p.points.map((x) => ({ at: x.at, value: x.memMb }))}
                                label={`${p.name} memory over the last ${range.label}, peak ${peak.toFixed(0)} megabytes`}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          </>
        )}
      </div>
      </section>

      <Advanced label="About these figures">
        <p>CPU is a share of one core, so a project can pass 100%.</p>
        <p>Readings are taken every five minutes. A gap in a line means none was taken then.</p>
      </Advanced>
    </div>
  );
}
