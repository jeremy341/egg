import Link from "next/link";
import {
  ArrowFatLineUpIcon,
  EyeIcon,
  GitBranchIcon,
  GitCommitIcon,
} from "@phosphor-icons/react/dist/ssr";
import { CommitLink } from "@/components/commit-link";
import { DeploymentActions } from "@/components/deployment-actions";
import { StatusDot } from "@/components/status-dot";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { commitUrl } from "@/lib/github";
import type { DeploymentView } from "@/server/queries";
import { cn } from "@/lib/utils";

function EnvPill({ deployment }: { deployment: DeploymentView }) {
  const current = deployment.isCurrent;
  const Icon = deployment.env === "preview" ? EyeIcon : ArrowFatLineUpIcon;
  return (
    <span
      className={cn(
        "inline-flex h-6 items-center gap-1.5 rounded-full px-2 text-[12px] font-medium tracking-[-0.02em]",
        current
          ? "bg-brand text-brand-foreground"
          : "shadow-border-base bg-background"
      )}
    >
      <Icon aria-hidden="true" className="size-3.5" weight={current ? "fill" : "regular"} />
      {deployment.env === "preview" ? "Preview" : "Production"}
    </span>
  );
}

export function DeploymentRow({
  deployment,
  showProject = true,
  demo = false,
  live = false,
  selected = false,
  onSelectedChange,
}: {
  deployment: DeploymentView;
  showProject?: boolean;
  /** Sample data on the homepage: no links and no actions menu. */
  demo?: boolean;
  /**
   * A row of the public homepage feed (implies the demo layout). The whole row opens the commit on
   * GitHub in a new tab. The owner's public name is shown as text in place of the avatar.
   */
  live?: boolean;
  selected?: boolean;
  /** When given, the row shows a checkbox for compare and bulk actions. */
  onSelectedChange?: (checked: boolean) => void;
}) {
  const selectable = !demo && onSelectedChange !== undefined;
  const href = `/projects/${deployment.projectSlug}/deployments/${deployment.id}`;
  const title = deployment.commit ?? `${deployment.source} deployment`;
  const commitHref = live ? commitUrl(deployment.repo, deployment.sha) : null;

  return (
    <li
      className={cn(
        "density-row relative grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1.5 px-4 py-3 @min-[60rem]:gap-x-3 @min-[60rem]:gap-y-3",
        selectable && "pl-12",
        selected && "bg-[var(--ds-gray-alpha-100)]",
        (!demo || live) &&
          "row-focus transition-colors duration-(--dur-fast) hover:bg-[var(--ds-gray-alpha-100)]",
        showProject
          ? "@min-[60rem]:grid-cols-[150px_minmax(0,1.6fr)_110px_120px_minmax(0,1fr)_88px_32px]"
          : "@min-[60rem]:grid-cols-[minmax(0,1.6fr)_110px_120px_minmax(0,1fr)_88px_32px]",
        "@min-[60rem]:items-center"
      )}
    >
      {selectable ? (
        <label className="absolute inset-y-0 left-0 z-10 flex w-11 cursor-pointer items-center justify-center">
          <input
            type="checkbox"
            className="size-4 cursor-pointer"
            checked={selected}
            onChange={(e) => onSelectedChange(e.target.checked)}
            aria-label={`Select deployment ${(deployment.sha ?? deployment.id).slice(0, 7)} of ${deployment.projectName}`}
          />
        </label>
      ) : null}

      {showProject ? (
        <p className="relative z-10 hidden min-w-0 @min-[60rem]:block">
          <Link
            href={`/projects/${deployment.projectSlug}`}
            className="truncate font-medium tracking-[-0.02em] text-foreground underline-offset-4 hover:underline focus-visible:underline"
          >
            {deployment.projectName}
          </Link>
        </p>
      ) : null}

      <p className="col-start-1 row-start-1 min-w-0 self-center truncate @min-[60rem]:col-auto @min-[60rem]:row-auto">
          {showProject ? (
            <span className="mr-2 font-medium tracking-[-0.02em] max-sm:block @min-[60rem]:hidden">
              {deployment.projectName}
            </span>
          ) : null}
          {live && commitHref ? (
            <a
              href={commitHref}
              target="_blank"
              rel="noreferrer"
              className="after:absolute after:inset-0 after:content-['']"
            >
              {title}
              <span className="sr-only"> (opens the commit on GitHub in a new tab)</span>
            </a>
          ) : demo ? (
            title
          ) : (
            <Link href={href} className="after:absolute after:inset-0 after:content-['']">
              {title}
            </Link>
          )}
      </p>

      {/* Under the title in a narrow list; its own columns in a wide one. */}
      <div className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 @min-[60rem]:contents">
        <StatusDot
          state={deployment.state}
          className={cn("shrink-0", deployment.state === "ready" && "font-normal text-muted-foreground")}
        />
        <span>
          <EnvPill deployment={deployment} />
        </span>
        <p className="flex min-w-0 items-center gap-3 overflow-hidden font-mono text-[13px] text-muted-foreground">
          <span className="flex shrink-0 items-center gap-1">
            <GitCommitIcon aria-hidden="true" className="size-4 shrink-0" />
            {deployment.sha ? (
              <CommitLink repo={deployment.repo} sha={deployment.sha} link={!demo || live} />
            ) : (
              deployment.id.slice(0, 7)
            )}
          </span>
          <span className="flex min-w-0 items-center gap-1">
            <GitBranchIcon aria-hidden="true" className="size-4 shrink-0" />
            <span className="truncate" title={deployment.branch}>
              {deployment.branch}
            </span>
          </span>
          {deployment.pr ? (
            <span className="shrink-0 rounded-sm bg-[var(--ds-gray-100)] px-1.5 py-0.5 text-[11px] leading-none text-foreground">
              PR #{deployment.pr}
            </span>
          ) : null}
        </p>
        <p className="ml-auto flex shrink-0 items-center justify-end gap-2 text-muted-foreground">
          <span className="tabular whitespace-nowrap">{deployment.age}</span>
          {live ? (
            deployment.author ? <span className="max-w-[16ch] truncate text-label">{deployment.author}</span> : null
          ) : (
            <Avatar size="sm" className="max-sm:hidden">
              <AvatarFallback className="text-[10px] uppercase">
                {(deployment.author ?? "?").slice(0, 2)}
              </AvatarFallback>
            </Avatar>
          )}
        </p>
      </div>

      <div className="relative z-10 col-start-2 row-start-1 hidden justify-self-end md:block @min-[60rem]:col-auto @min-[60rem]:row-auto">
        {demo ? null : <DeploymentActions deployment={deployment} canAct={deployment.canAct ?? true} />}
      </div>
    </li>
  );
}
