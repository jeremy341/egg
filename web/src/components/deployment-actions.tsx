"use client";

import { Fragment } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowCounterClockwiseIcon,
  ArrowsClockwiseIcon,
  DotsThreeIcon,
  ProhibitIcon,
  TerminalWindowIcon,
} from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { api } from "@/components/api";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "@/components/ui/toast";
import { APP_STOPPED_HINT } from "@/lib/app-stopped";
import { isActive } from "@/lib/status";

export type ActionableDeployment = {
  id: string;
  projectSlug: string;
  env: "production" | "preview";
  rawState: string;
  isCurrent: boolean;
  cleanedUp: boolean;
  /** The live release, when the server may no longer run it. */
  canReapply?: boolean;
  /** The owner stopped the app: production redeploys and rollbacks are off until they press Start. */
  appStopped?: boolean;
};

type Action = "redeploy" | "rollback" | "cancel";

const ACTION_TEXT: Record<Action, string> = {
  redeploy: "Redeploy",
  rollback: "Instant rollback",
  cancel: "Cancel",
};
const ACTION_ICON: Record<Action, Icon> = {
  redeploy: ArrowsClockwiseIcon,
  rollback: ArrowCounterClockwiseIcon,
  cancel: ProhibitIcon,
};

/** The write actions the menu offers, in order. A viewer gets none: the server refuses each one. */
export function writeActions(
  canAct: boolean,
  d: Pick<ActionableDeployment, "env" | "rawState" | "isCurrent" | "cleanedUp" | "canReapply">
): Action[] {
  if (!canAct) return [];
  const actions: Action[] = ["redeploy"];
  if (d.env === "production" && d.rawState === "ready" && (!d.isCurrent || d.canReapply) && !d.cleanedUp) {
    actions.push("rollback");
  }
  if (isActive(d.rawState)) actions.push("cancel");
  return actions;
}

/** Why an action is switched off, or null when it is available. A stopped app is only started with Start. */
export function disabledReason(action: Action, d: Pick<ActionableDeployment, "env" | "appStopped">): string | null {
  return d.appStopped && d.env === "production" && action !== "cancel" ? APP_STOPPED_HINT : null;
}

/** Redeploy, roll back, cancel. Each calls the API and refreshes the page. A viewer, who can only read, gets the log link. */
export function DeploymentActions({
  deployment,
  canAct = true,
}: {
  deployment: ActionableDeployment;
  canAct?: boolean;
}) {
  const router = useRouter();
  const d = deployment;

  async function run(action: Action) {
    try {
      const res = await api<{ deployment: { id: string } | null }>(
        `/api/deployments/${d.id}/${action}`,
        { method: "POST" }
      );
      if (res.deployment && action !== "cancel") {
        router.push(`/projects/${d.projectSlug}/deployments/${res.deployment.id}`);
      } else {
        router.refresh();
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Something went wrong");
    }
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Actions for deployment ${d.id.slice(0, 7)}`}
            />
          }
        >
          <DotsThreeIcon aria-hidden="true" weight="bold" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52 max-w-[min(20rem,90vw)]">
          <DropdownMenuItem
            render={<Link href={`/projects/${d.projectSlug}/deployments/${d.id}`} />}
          >
            <TerminalWindowIcon />
            View logs
          </DropdownMenuItem>
          {writeActions(canAct, d).map((action, i) => {
            const ActionIcon = ACTION_ICON[action];
            const reason = disabledReason(action, d);
            return (
              <Fragment key={action}>
                {i > 0 ? <DropdownMenuSeparator /> : null}
                <DropdownMenuItem disabled={reason !== null} onClick={() => void run(action)}>
                  <ActionIcon />
                  <span className="flex flex-col">
                    {action === "rollback" && d.isCurrent ? "Re-apply release" : ACTION_TEXT[action]}
                    {reason ? <span className="text-label font-normal text-muted-foreground">{reason}</span> : null}
                  </span>
                </DropdownMenuItem>
              </Fragment>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
