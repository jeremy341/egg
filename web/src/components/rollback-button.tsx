"use client";

import { useId } from "react";
import { useRouter } from "next/navigation";
import { ArrowCounterClockwiseIcon } from "@phosphor-icons/react";
import { api } from "@/components/api";
import { ConfirmDialog } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

/**
 * Switch production back to an earlier release that is still on the server, after a confirmation.
 * `targetId` is that earlier deployment, or null when there is none.
 */
export function RollbackButton({
  targetId,
  targetLabel,
  projectSlug,
  disabledReason,
}: {
  targetId: string | null;
  /** Names the release in the confirmation, for example its commit message. */
  targetLabel?: string;
  projectSlug: string;
  /** Switches the button off and says why, for example that the app is stopped. */
  disabledReason?: string;
}) {
  const router = useRouter();
  const hintId = useId();

  // A throw keeps the dialog open and shows the message there.
  async function rollback() {
    const res = await api<{ deployment: { id: string } }>(
      `/api/deployments/${targetId}/rollback`,
      { method: "POST" }
    );
    router.push(`/projects/${projectSlug}/deployments/${res.deployment.id}`);
  }

  const hint = disabledReason ?? (targetId
    ? "Switches back to the previous release. Database changes are not reversed."
    : "There is no earlier release on your server to switch back to.");
  const off = !targetId || Boolean(disabledReason);
  const content = (
    <>
      <ArrowCounterClockwiseIcon aria-hidden="true" />
      <span className="sm:hidden">Rollback</span>
      <span className="max-sm:hidden">Instant rollback</span>
    </>
  );

  return (
    <>
      {off ? (
        <Tooltip>
          <TooltipTrigger
            render={<Button variant="outline" disabled aria-describedby={hintId} className="max-sm:h-10" />}
          >
            {content}
          </TooltipTrigger>
          <TooltipContent className="max-w-60">{hint}</TooltipContent>
        </Tooltip>
      ) : (
        <ConfirmDialog
          trigger={
            <Button variant="outline" aria-describedby={hintId} title={hint} className="max-sm:h-10">
              {content}
            </Button>
          }
          title="Roll back production?"
          description={`Production switches back to ${targetLabel ? `"${targetLabel}"` : "the previous release"}. Database changes are not reversed.`}
          confirmLabel="Roll back"
          pendingLabel="Rolling back…"
          onConfirm={rollback}
        />
      )}
      <span id={hintId} className="sr-only">
        {hint}
      </span>
    </>
  );
}
