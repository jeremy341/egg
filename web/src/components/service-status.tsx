"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowClockwiseIcon, PowerIcon } from "@phosphor-icons/react";
import { api } from "@/components/api";
import { Swap } from "@/components/motion/swap";
import { StatusIndicator } from "@/components/status-dot";
import { ConnectionAlert } from "@/components/connection-alert";
import { ConfirmDialog } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { describeConnectionError } from "@/lib/connection-error";
import { APP_STOPPED_HINT } from "@/lib/app-stopped";
import { cn } from "@/lib/utils";
import type { ServiceState, ServiceStatus } from "@/server/service-status";

const REFRESH_MS = 30_000;

const LABEL: Record<ServiceState, string> = {
  running: "Running",
  starting: "Starting",
  failed: "Crashed",
  stopped: "Stopped",
  not_deployed: "Not deployed",
  unknown: "Unknown",
};

type Tone = "ready" | "building" | "error" | "warning" | "neutral";

const TONE: Record<ServiceState, Tone> = {
  running: "ready",
  starting: "building",
  failed: "error",
  stopped: "neutral",
  not_deployed: "neutral",
  unknown: "neutral",
};

export function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m}m ${seconds % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function Item({
  label,
  children,
  lead = false,
}: {
  label: string;
  children: React.ReactNode;
  /** The first fact: set larger than the rest. */
  lead?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="mb-1 text-label text-muted-foreground">{label}</dt>
      <dd className={cn("font-medium tracking-[-0.02em]", lead && "text-body-lg")}>{children}</dd>
    </div>
  );
}

/**
 * How the production service is doing, read from the container. The server
 * reuses a reading under 30 seconds old, so opening the page does not always
 * open an SSH session. It looks again every 30 seconds while the tab is
 * visible, shows when the reading was taken, and Check now always asks.
 */
export function ServiceCard({ projectId, workloadKind = "web", stopped = false }: { projectId: string; workloadKind?: "web" | "worker"; stopped?: boolean }) {
  const worker = workloadKind === "worker";
  const [status, setStatus] = useState<ServiceStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [restartMsg, setRestartMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const inFlight = useRef(false);
  /** A check asked for while one is running. One follow-up is kept, and it is fresh if any request asked for fresh. */
  const pending = useRef(false);
  const pendingFresh = useRef(false);

  /** Ask the container. State changes only happen after the answer arrives. */
  const check = useCallback(async (fresh = false): Promise<void> => {
    if (inFlight.current) {
      // Not dropped: one follow-up check runs when the one in flight ends.
      pending.current = true;
      pendingFresh.current = pendingFresh.current || fresh;
      return;
    }
    inFlight.current = true;
    let ask = fresh;
    try {
      // One more pass runs if a check was asked for while the last pass was in flight.
      // Check now keeps its spinner until that pass has answered.
      do {
        pending.current = false;
        pendingFresh.current = false;
        try {
          // The server reuses a reading under 30 seconds old; `fresh` always asks the container.
          const res = await api<{ status: ServiceStatus }>(
            `/api/projects/${projectId}/status${ask ? "?fresh=1" : ""}`
          );
          setStatus(res.status);
          setError(null);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not check the service");
        }
        ask = pendingFresh.current;
      } while (pending.current);
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, [projectId]);

  const checkNow = useCallback(() => {
    setLoading(true);
    void check(true);
  }, [check]);

  /** Throws on failure, so the confirm dialog stays open and shows the message. */
  const restart = useCallback(async () => {
    setRestartMsg(null);
    await api(`/api/projects/${projectId}/restart`, { method: "POST", body: {} });
    setRestartMsg({ ok: true, text: "Restarted." });
    // Give systemd a moment before asking how it came back.
    setTimeout(() => void check(true), 2500);
  }, [projectId, check]);

  useEffect(() => {
    // Reading the container is an external side effect, which is what effects are for.
    void check();
    const timer = setInterval(() => {
      if (!document.hidden) void check();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [check]);

  const http = status?.http;
  // While the host cannot be reached a restart would only fail, so it is off until a check succeeds.
  const unreachable = error !== null && describeConnectionError(error).connection;

  return (
    <section
      aria-labelledby="service-heading"
      className="overflow-hidden rounded-lg bg-card shadow-border-small"
    >
      {/* Wraps on a narrow phone or with larger text, so neither button is cut off at the card edge. */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
        <h2 id="service-heading" className="text-title-3">
          {worker ? "Worker process" : "Service"}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <ConfirmDialog
            trigger={
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={status?.state === "not_deployed" || unreachable || stopped}
                title={stopped ? APP_STOPPED_HINT : undefined}
              >
                <PowerIcon aria-hidden="true" />
                Restart
              </Button>
            }
            title="Restart the service?"
            description={worker ? "The worker stops processing for a few seconds." : "The app is offline for a few seconds."}
            confirmLabel="Restart"
            pendingLabel="Restarting…"
            onConfirm={restart}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={checkNow}
            loading={loading}
          >
            <ArrowClockwiseIcon aria-hidden="true" />
            Check now
          </Button>
        </div>
      </div>

      {stopped ? (
        <p className="border-b px-4 py-2 text-label text-muted-foreground">{APP_STOPPED_HINT} Restart is off until then.</p>
      ) : null}

      <div
        role="status"
        className={restartMsg ? "border-b px-4 py-2 text-label text-muted-foreground" : "sr-only"}
      >
        {restartMsg ? <Swap value={restartMsg.text}>{restartMsg.text}</Swap> : null}
      </div>

      {status ? (
        <>
          <dl className={cn("grid gap-x-6 gap-y-5 p-4 sm:grid-cols-2", worker ? "lg:grid-cols-4" : "lg:grid-cols-5")}>
            <Item label="Status" lead>
              <Swap value={status.state}>
                <StatusIndicator
                  tone={TONE[status.state]}
                  pending={status.state === "starting"}
                  label={LABEL[status.state]}
                />
              </Swap>
            </Item>
            <Item label="Uptime">
              <Swap
                value={status.uptimeSeconds !== null ? formatUptime(status.uptimeSeconds) : "No reading"}
                className="tabular"
              >
                {status.uptimeSeconds !== null ? formatUptime(status.uptimeSeconds) : "No reading"}
              </Swap>
            </Item>
            <Item label="Memory">
              <Swap value={status.memoryMb ?? "No reading"} className="tabular">
                {status.memoryMb !== null ? `${status.memoryMb} MB` : "No reading"}
              </Swap>
            </Item>
            <Item label="Restarts">
              <Swap value={status.restarts ?? "No reading"} className="tabular">
                {status.restarts ?? "No reading"}
              </Swap>
            </Item>
            {!worker && <Item label="Health check">
              <Swap value={http ? `${http.code}-${http.ms}` : "none"}>
                {http === null || http === undefined ? (
                  <span className="font-normal text-muted-foreground">Not checked</span>
                ) : http.code === 0 ? (
                  <span className="text-destructive">No answer</span>
                ) : (
                  <span className="tabular">
                    HTTP {http.code}
                    {http.ms !== null ? (
                      <span className="font-normal text-muted-foreground"> in {http.ms} ms</span>
                    ) : null}
                  </span>
                )}
              </Swap>
            </Item>}
          </dl>
          <p className="border-t px-4 py-2 text-caption text-muted-foreground">
            Checked{" "}
            <time dateTime={status.checkedAt} className="tabular">
              {new Date(status.checkedAt).toLocaleTimeString(undefined, {
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
              })}
            </time>
            . Readings are reused for 30 seconds; Check now asks the container again.
          </p>
        </>
      ) : error ? null : (
        <div role="status">
          <span className="sr-only">Checking your container…</span>
          <div aria-hidden="true" className={cn("grid gap-x-6 gap-y-5 p-4 sm:grid-cols-2", worker ? "lg:grid-cols-4" : "lg:grid-cols-5")}>
            {(worker ? ["Status", "Uptime", "Memory", "Restarts"] : ["Status", "Uptime", "Memory", "Restarts", "Health check"]).map((label) => (
              <div key={label}>
                <p className="mb-1 text-label text-muted-foreground">{label}</p>
                <div className="flex h-5 items-center">
                  <Skeleton className="h-3.5 w-20" />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {error ? (
        <div className="p-4">
          <ConnectionAlert
            message={error}
            onRetry={checkNow}
            retrying={loading}
            note={status ? "The last answer is shown above." : undefined}
          />
        </div>
      ) : null}
    </section>
  );
}
