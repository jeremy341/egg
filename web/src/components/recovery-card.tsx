"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/components/api";
import { sentToConfirmSignIn } from "@/components/confirm-sign-in";
import { recoveryBody } from "@/components/operator-requests";
import { Card } from "@/components/settings-ui";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/alert-dialog";

type Lock = {
  serverId: string;
  holder: string | null;
  lockAt: string | null;
  jobId: string | null;
  jobState: string | null;
  workerId: string | null;
  heartbeatAt: string | null;
  deploymentState: string | null;
};
type StaleJob = { jobId: string; deploymentId: string; workerId: string | null; heartbeatAt: string | null; state: string; serverId: string };
type Adoption = { id: string; projectId: string; confirmedAt: string | null; resolution: string };
type Guards = { locks: Lock[]; jobs: StaleJob[]; adoptions: Adoption[] };

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "unknown");

/**
 * Operator view of work left behind by a dead worker: stale build locks and stale running
 * jobs, read from GET /api/admin/recovery. Recovering a lock posts to
 * POST /api/admin/recovery/[serverId], and only after the operator confirms the original
 * worker and its remote build scopes are stopped. The server still refuses a lock that is
 * not stale, so this never clears a build that is still running.
 */
export function RecoveryCard() {
  const router = useRouter();
  const [guards, setGuards] = useState<Guards | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);

  async function load() {
    setLoading(true); setError(null);
    try {
      const data = await api<{ guards: Guards }>("/api/admin/recovery");
      setGuards(data.guards);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load stuck work.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const data = await api<{ guards: Guards }>("/api/admin/recovery");
        if (alive) setGuards(data.guards);
      } catch (err) {
        if (alive) setError(err instanceof Error ? err.message : "Could not load stuck work.");
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, []);

  const empty = guards && guards.locks.length === 0 && guards.jobs.length === 0 && guards.adoptions.length === 0;

  return (
    <Card
      id="recovery-heading"
      title="Stuck work"
      description="Builds and jobs left behind by a worker that stopped. Recover a build only after you have confirmed its worker is gone."
    >
      <div className="space-y-4 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>Refresh</Button>
          {loading && !guards ? <span className="text-muted-foreground">Loading…</span> : null}
        </div>
        {error ? <Alert role="alert" tone="error">{error}</Alert> : null}
        {notice ? <Alert role="status" tone="success">{notice}</Alert> : null}
        {empty ? <p className="text-muted-foreground">Nothing is stuck. No stale locks, stale jobs or interrupted app imports.</p> : null}

        {guards && guards.locks.length > 0 ? (
          <section aria-labelledby="stuck-locks" className="space-y-3">
            <h3 id="stuck-locks" className="text-label text-muted-foreground">Build locks held by a stale build</h3>
            <ul className="space-y-3">
              {guards.locks.map((lock) => (
                <li key={`${lock.serverId}-${lock.holder}`} className="rounded-md border p-3">
                  <LockRow lock={lock} onRecovered={(message) => { setNotice(message); void load(); router.refresh(); }} />
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {guards && guards.jobs.length > 0 ? (
          <section aria-labelledby="stuck-jobs" className="space-y-2">
            <h3 id="stuck-jobs" className="text-label text-muted-foreground">Running jobs with no recent heartbeat</h3>
            <ul className="space-y-1">
              {guards.jobs.map((job) => (
                <li key={job.jobId} className="break-all font-mono text-[13px]">
                  Job {job.jobId.slice(0, 8)} · deployment {job.deploymentId.slice(0, 8)} · {job.state} · last heartbeat {when(job.heartbeatAt)}
                </li>
              ))}
            </ul>
            <p className="text-muted-foreground">Inspect these on their server. This screen recovers build locks only.</p>
          </section>
        ) : null}

        {guards && guards.adoptions.length > 0 ? (
          <section aria-labelledby="stuck-adoptions" className="space-y-2">
            <h3 id="stuck-adoptions" className="text-label text-muted-foreground">Interrupted app imports</h3>
            {guards.adoptions.map((plan) => (
              <div key={plan.id} className="space-y-2">
                <p className="text-muted-foreground">Project {plan.projectId.slice(0, 8)}: {plan.resolution}</p>
                <ConfirmDialog
                  trigger={<Button variant="destructive" size="sm">Resolve import</Button>}
                  title="Resolve this import?"
                  description="Egg removes the service it made for this import, starts the original service and marks the import failed. The guards on the server are released only when the original answers again."
                  confirmLabel="Resolve import"
                  pendingLabel="Resolving…"
                  tone="destructive"
                  onConfirm={async () => {
                    try {
                      await api(`/api/admin/recovery/adoptions/${encodeURIComponent(plan.id)}`, { method: "POST", body: { confirm: true } });
                    } catch (err) {
                      if (sentToConfirmSignIn(err, "/admin#recovery-heading")) return;
                      throw err;
                    }
                    setNotice("The import was resolved and the original service is running.");
                    void load();
                    router.refresh();
                  }}
                />
              </div>
            ))}
          </section>
        ) : null}
      </div>
    </Card>
  );
}

function LockRow({ lock, onRecovered }: { lock: Lock; onRecovered: (message: string) => void }) {
  const [stopped, setStopped] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canRecover = Boolean(lock.jobId && lock.workerId && lock.holder && lock.lockAt);

  async function recover() {
    setError(null);
    const body = recoveryBody({
      workerId: lock.workerId,
      holder: lock.holder,
      lockAt: lock.lockAt,
      workerStoppedConfirmed: stopped,
    });
    if (!body.ok) throw new Error(body.error);
    try {
      const { message } = await api<{ message: string }>(`/api/admin/recovery/${encodeURIComponent(lock.serverId)}`, { method: "POST", body: body.value });
      setStopped(false);
      onRecovered(`Build ${lock.holder?.slice(0, 8)} was recovered. ${message}`);
    } catch (err) {
      if (!sentToConfirmSignIn(err, "/admin#recovery-heading")) throw err;
    }
  }

  return (
    <div className="space-y-2">
      <p className="font-medium">Build {lock.holder?.slice(0, 8) ?? "unknown"} on server {lock.serverId.slice(0, 8)}</p>
      <p className="text-muted-foreground">
        Lock taken {when(lock.lockAt)} · worker <span className="font-mono">{lock.workerId ?? "none"}</span> · last heartbeat {when(lock.heartbeatAt)} · deployment {lock.deploymentState ?? "unknown"}
      </p>
      {canRecover ? (
        <ConfirmDialog
          trigger={<Button variant="destructive" size="sm">Recover this build</Button>}
          title="Recover this build?"
          description="Egg stops the build's remote scopes and marks the deployment failed. Only continue if you have checked the server and the original worker is no longer running."
          confirmLabel="Recover build"
          pendingLabel="Recovering…"
          tone="destructive"
          onConfirm={recover}
        >
          <label className="mt-4 flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={stopped} onChange={(e) => setStopped(e.target.checked)} />
            <span>I checked the server and confirmed the original build worker and its remote build commands have stopped.</span>
          </label>
        </ConfirmDialog>
      ) : (
        <p className="text-muted-foreground">No running job is attached to this lock, so it cannot be recovered from this screen. Inspect the server by hand.</p>
      )}
      {error ? <Alert role="alert" tone="error">{error}</Alert> : null}
    </div>
  );
}
