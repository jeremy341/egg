"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/components/api";
import { Card } from "@/components/settings-ui";
import { Alert } from "@/components/ui/alert";
import { ConfirmDialog } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useServerValue } from "@/components/kept-page-state";
import type { ProjectView } from "@/server/queries";

/**
 * Take the whole app offline and bring it back. The settings, address, variables and data stay.
 * Uses the same lifecycle route as the Live controls on the current production deployment.
 */
export function AppPowerCard({ project, deploymentId }: { project: ProjectView; deploymentId: string | null }) {
  const router = useRouter();
  const [stopped, setStopped] = useServerValue(project.stoppedAt !== null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ stopped: boolean; text: string } | null>(null);
  const worker = project.workloadKind === "worker";

  async function send(action: "start" | "stop") {
    setError(null);
    setDone(null);
    await api(`/api/deployments/${encodeURIComponent(deploymentId ?? "")}/lifecycle`, { method: "POST", body: { action } });
    setStopped(action === "stop");
    setDone({ stopped: action === "stop", text: action === "stop" ? "The app is stopped." : "The app is starting. Monitoring checks it again." });
    router.refresh();
  }

  async function start() {
    setStarting(true);
    try {
      await send("start");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start the app.");
    } finally {
      setStarting(false);
    }
  }

  return (
    <Card
      id="power-heading"
      title={stopped ? "This app is stopped" : "Stop the app"}
      description={
        stopped
          ? "Egg does not check it and sends no alerts. Start it to bring back the same release with the same settings."
          : `${worker ? "The worker stops running" : "Visitors see an error"} until you start it again. Settings, variables, domains and data are kept.`
      }
      docsHref="/docs/projects#projects-stop"
      docsTopic="stopping an app"
    >
      <div className="space-y-4">
        <ul className="list-disc space-y-1 pl-4 text-label text-muted-foreground">
          <li>While stopped, the app stays off when your container restarts.</li>
          <li>Only Start runs it again. Pushes, the deploy hook, archive uploads, deploys, rollbacks and restarts are refused or skipped until then.</li>
          <li>Scheduled jobs, previews and other Compose services keep running.</li>
        </ul>
        {deploymentId === null ? (
          <p className="text-muted-foreground">Nothing is deployed yet, so there is nothing to stop.</p>
        ) : stopped ? (
          <Button loading={starting} onClick={() => void start()}>
            {starting ? "Starting…" : "Start app"}
          </Button>
        ) : (
          <ConfirmDialog
            trigger={<Button variant="outline">Stop app</Button>}
            title={`Stop ${project.name}?`}
            description={`${worker ? "The worker stops running" : "Its address shows an error"} until you start it again. Nothing is deleted.`}
            confirmLabel="Stop app"
            pendingLabel="Stopping…"
            tone="destructive"
            onConfirm={() => send("stop")}
          />
        )}
        {/* Dropped once the app is stopped or started some other way, so it never contradicts the card. */}
        {done && done.stopped === stopped ? <Alert role="status" tone="success">{done.text}</Alert> : null}
        {error ? <Alert role="alert" tone="error">{error}</Alert> : null}
      </div>
    </Card>
  );
}
