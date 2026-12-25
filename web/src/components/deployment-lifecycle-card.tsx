"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { api, apiErrorCode } from "@/components/api";
import { lifecycleBody, type LifecycleBody } from "@/components/operator-requests";
import { Card, Label } from "@/components/settings-ui";
import { APP_STOPPED_HINT } from "@/lib/app-stopped";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";

type LifecycleResult = { action: string; deploymentId: string; output: string };

/**
 * Start, stop, restart and resource limits for the current production release, through
 * POST /api/deployments/[id]/lifecycle. The server requires the project owner and a ready,
 * current production deployment; a refusal is shown as its message. Stop and restart cause
 * downtime, so they ask first. Scale changes limits on the running container or service.
 */
export function DeploymentLifecycleCard({ deploymentId, appStopped = false }: { deploymentId: string; appStopped?: boolean }) {
  const router = useRouter();
  const endpoint = `/api/deployments/${encodeURIComponent(deploymentId)}/lifecycle`;
  const [volumes, setVolumes] = useState<string[] | null>(null);
  const [volumeError, setVolumeError] = useState<string | null>(null);
  /** The server answers "conflict" when there are no Docker volumes to speak of, as for a native app. */
  const [noDocker, setNoDocker] = useState(false);
  const [memoryMb, setMemoryMb] = useState("");
  const [cpuPercent, setCpuPercent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const data = await api<{ deploymentId: string; volumes: string[] }>(endpoint);
        if (alive) setVolumes(data.volumes);
      } catch (err) {
        if (!alive) return;
        // A native deployment has no Docker volumes; that is not an error worth showing.
        if (apiErrorCode(err) === "conflict") setNoDocker(true);
        else setVolumeError(err instanceof Error ? err.message : "Could not list volumes.");
      }
    })();
    return () => { alive = false; };
  }, [endpoint]);

  async function send(body: LifecycleBody) {
    setBusy(true); setError(null); setResult(null);
    try {
      const data = await api<LifecycleResult>(endpoint, { method: "POST", body });
      setResult(data.output || `${body.action} sent.`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "The operation failed.");
      throw err;
    } finally {
      setBusy(false);
    }
  }

  // Validate the form before opening the confirmation, so a bad value is shown next to the field.
  const scale = lifecycleBody("scale", { memoryMb, cpuPercent });

  return (
    <Card
      id="lifecycle-heading"
      title="Live controls"
      description="Act on the running production release. Limits take effect on the running service; stop and restart interrupt it."
    >
      <div className="space-y-5 text-sm">
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" disabled={busy} onClick={() => void send({ action: "start" }).catch(() => undefined)}>
            Start
          </Button>
          <ConfirmDialog
            trigger={<Button variant="outline" disabled={busy || appStopped} title={appStopped ? APP_STOPPED_HINT : undefined}>Restart</Button>}
            title="Restart this release?"
            description="The app stops for a moment while it starts again. Visitors can see errors during that time."
            confirmLabel="Restart"
            pendingLabel="Restarting…"
            onConfirm={() => send({ action: "restart" })}
          />
          <ConfirmDialog
            trigger={<Button variant="destructive" disabled={busy}>Stop</Button>}
            title="Stop this release?"
            description="The app goes offline until you start it again. Its settings and data are kept, and monitoring stops checking it."
            confirmLabel="Stop app"
            pendingLabel="Stopping…"
            tone="destructive"
            onConfirm={() => send({ action: "stop" })}
          />
        </div>
        {appStopped ? <p className="text-muted-foreground">{APP_STOPPED_HINT} Restart is off until then.</p> : null}

        <form
          className="space-y-3"
          onSubmit={(e) => e.preventDefault()}
          aria-labelledby="limits-heading"
        >
          <h3 id="limits-heading" className="text-label text-muted-foreground">Resource limits</h3>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="limit-memory">Memory limit (MB)</Label>
              <Input id="limit-memory" inputMode="numeric" value={memoryMb} placeholder="128 to 32768" onChange={(e) => setMemoryMb(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="limit-cpu">CPU limit (percent)</Label>
              <Input id="limit-cpu" inputMode="numeric" value={cpuPercent} placeholder="1 to 6400" onChange={(e) => setCpuPercent(e.target.value)} />
            </div>
          </div>
          {scale.ok ? (
            <ConfirmDialog
              trigger={<Button variant="outline" disabled={busy}>Review limits</Button>}
              title="Change resource limits?"
              description="The new limits apply to the running release now. A limit that is too low can make the app slow or get it stopped."
              confirmLabel="Apply limits"
              pendingLabel="Applying…"
              onConfirm={() => send(scale.value)}
            />
          ) : (
            <p role="alert" className="text-[var(--status-error)]">{scale.error}</p>
          )}
        </form>

        {result ? <Alert role="status" tone="success">{result}</Alert> : null}
        {error ? <Alert role="alert" tone="error">{error}</Alert> : null}

        <div className="space-y-1" hidden={noDocker}>
          <h3 className="text-label text-muted-foreground">Docker volumes</h3>
          {volumeError ? <p className="text-muted-foreground">{volumeError}</p> : null}
          {volumes === null && !volumeError ? <p className="text-muted-foreground">Loading volumes…</p> : null}
          {volumes && volumes.length === 0 ? <p className="text-muted-foreground">No volumes belong to this project. Nothing here is deleted by these controls.</p> : null}
          {volumes && volumes.length > 0 ? (
            <ul className="space-y-1 font-mono text-[13px]">
              {volumes.map((name) => <li key={name} className="break-all">{name}</li>)}
            </ul>
          ) : null}
        </div>
      </div>
    </Card>
  );
}
