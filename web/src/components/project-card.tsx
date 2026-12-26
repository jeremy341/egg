import Link from "next/link";
import {
  GitCommitIcon,
  GitBranchIcon,
  GithubLogoIcon,
} from "@phosphor-icons/react/dist/ssr";
import { CommitLink } from "@/components/commit-link";
import { StatusDot, StatusIndicator } from "@/components/status-dot";
import { PixelAvatar } from "@/components/ui/pixel-avatar";
import type { ProjectView } from "@/server/queries";
import { cn } from "@/lib/utils";

/** The production release where there is one, so a preview's commit is not shown as what is live. */
function shownRelease(project: ProjectView) {
  const p = project.production;
  return p
    ? { state: p.state, commit: p.commit, sha: p.sha, shaFull: p.shaFull, age: p.age }
    : { state: project.state, commit: project.lastCommit, sha: project.lastSha, shaFull: project.lastShaFull, age: project.lastAge };
}

function commitText(project: ProjectView) {
  const release = shownRelease(project);
  return release.commit ?? (release.state ? "Deployment in progress" : "Not deployed yet");
}

const NEWER = { error: "Latest deploy failed", building: "New deploy running" };

/** The state mark, always with its word. A stopped app, then a monitor that cannot reach the app, wins. */
function ProjectStatus({ project }: { project: ProjectView }) {
  if (project.stoppedAt) return <StatusIndicator tone="neutral" label="Stopped" className="shrink-0" />;
  if (project.monitor === "down") {
    return <StatusIndicator tone="error" label={project.workloadKind === "worker" ? "Not running" : "Not answering"} className="shrink-0" />;
  }
  return (
    <StatusDot state={shownRelease(project).state} className="shrink-0" />
  );
}

/**
 * A project as a card (grid) or as a row in one shared list (`variant="row"`).
 * Both are a single link to the project. The row variant leaves the focus ring
 * to its `li` (see `.row-focus`).
 */
export function ProjectCard({
  project,
  variant = "card",
}: {
  project: ProjectView;
  variant?: "card" | "row";
}) {
  const address = project.workloadKind === "worker" ? "Background worker" : project.domains[0] ?? (project.listenPort === null ? "Port not configured" : `port ${project.listenPort}`);
  const href = `/projects/${project.slug}`;
  const release = shownRelease(project);
  const newer = project.production?.newer;

  if (variant === "row") {
    return (
      <Link
        href={href}
        className="density-row flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 transition-colors duration-(--dur-fast) hover:bg-[var(--ds-gray-alpha-100)]"
      >
        <PixelAvatar seed={project.slug} size={20} />
        <span className="min-w-0 grow basis-20 truncate font-medium tracking-[-0.02em]">
          {project.name}
        </span>
        <span className="hidden w-[24%] truncate text-label text-muted-foreground @xl:block">
          {address}
        </span>
        <span className="hidden w-[28%] truncate text-muted-foreground @3xl:block">
          {newer ? <span className={cn("mr-2", newer === "error" && "text-destructive")}>{NEWER[newer]}</span> : null}
          {commitText(project)}
        </span>
        {/* Fixed widths, so the columns line up from row to row. */}
        <span className="tabular hidden w-16 shrink-0 text-right text-label text-muted-foreground sm:block">
          {release.age}
        </span>
        <span className="flex shrink-0 sm:w-32">
          <ProjectStatus project={project} />
        </span>
      </Link>
    );
  }

  // The card link is stretched over the whole card (the name's `after`), so the
  // commit link can sit above it without being nested inside another anchor.
  return (
    <div className="card-interactive density-card row-focus relative flex h-full flex-col gap-4 rounded-lg bg-card p-4 shadow-border-small">
      {/* The state moves under the name when a narrow card or larger text would squeeze the name away. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <PixelAvatar seed={project.slug} size={32} />
        <div className="min-w-0 grow basis-20">
          <p className="truncate font-medium tracking-[-0.02em]">
            <Link href={href} className="after:absolute after:inset-0 after:content-['']">
              {project.name}
            </Link>
          </p>
          <p className="truncate text-label text-muted-foreground">{address}</p>
        </div>
        <ProjectStatus project={project} />
      </div>

      <p className="flex min-w-0 items-center gap-2">
        <GitCommitIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        {release.sha ? (
          <CommitLink
            repo={project.repo}
            sha={release.shaFull ?? release.sha}
            className="font-mono text-[12px] text-muted-foreground"
          />
        ) : null}
        <span className="truncate">{commitText(project)}</span>
      </p>
      {newer ? (
        <p className={cn("-mt-2 text-label", newer === "error" ? "text-destructive" : "text-muted-foreground")}>{NEWER[newer]}</p>
      ) : null}

      <p className="mt-auto flex min-w-0 items-center gap-2 text-label text-muted-foreground">
        {project.repoUrl.startsWith("https://github.com/") ? <GithubLogoIcon aria-hidden="true" className="size-4 shrink-0" /> : <GitBranchIcon aria-hidden="true" className="size-4 shrink-0" />}
        <span className="truncate">
          {project.repo ?? project.repoUrl.replace("https://github.com/", "")}
        </span>
        {release.age ? (
          <>
            <span aria-hidden="true">·</span>
            <span className="tabular shrink-0">{release.age}</span>
          </>
        ) : null}
      </p>
    </div>
  );
}
