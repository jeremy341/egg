"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { RocketLaunchIcon } from "@phosphor-icons/react";
import { api } from "@/components/api";
import { useResetAfterLeaving } from "@/components/kept-page-state";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** Queue a deployment of the production branch and open it. */
export function DeployButton({
  projectId,
  projectSlug,
  branch,
  label = "Deploy",
  variant = "default",
  disabledReason,
}: {
  projectId: string;
  projectSlug: string;
  branch?: string;
  label?: string;
  variant?: "default" | "outline";
  /** Switches the button off and says why, for example that the app is stopped. */
  disabledReason?: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const leaving = useResetAfterLeaving(() => setBusy(false));
  const hintId = useId();

  async function deploy() {
    setBusy(true);
    try {
      const res = await api<{ deployment: { id: string } }>(
        `/api/projects/${projectId}/deploy`,
        { method: "POST", body: branch ? { branch } : {} }
      );
      leaving();
      router.push(`/projects/${projectSlug}/deployments/${res.deployment.id}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not start the deployment");
      setBusy(false);
    }
  }

  const content = (
    <>
      <RocketLaunchIcon aria-hidden="true" />
      {busy ? "Starting…" : label}
    </>
  );
  if (!disabledReason) return <Button onClick={() => void deploy()} loading={busy} variant={variant} className="px-3">{content}</Button>;
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={<Button disabled variant={variant} aria-describedby={hintId} className="px-3" />}
        >
          {content}
        </TooltipTrigger>
        <TooltipContent className="max-w-60">{disabledReason}</TooltipContent>
      </Tooltip>
      <span id={hintId} className="sr-only">{disabledReason}</span>
    </>
  );
}
