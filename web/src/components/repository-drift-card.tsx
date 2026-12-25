"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { api, apiErrorCode } from "@/components/api";
import { driftDeployBody } from "@/components/operator-requests";
import { Card } from "@/components/settings-ui";
import { APP_STOPPED_HINT } from "@/lib/app-stopped";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/alert-dialog";

type Drift = {
  projectId: string;
  branch: string;
  headSha: string;
  deployedSha: string | null;
  needsDeployment: boolean;
};

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "none");

/**
 * Shows whether the production branch has a commit that no deploy has run for (a missed
 * GitHub push). Deploying it calls POST /api/projects/[id]/reconcile with the exact commit
 * just checked, so a branch that moved in the meantime is refused rather than deployed.
 */
export function RepositoryDriftCard({ projectId, slug, appStopped = false }: { projectId: string; slug: string; appStopped?: boolean }) {
  const router = useRouter();
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/reconcile`;
  const [drift, setDrift] = useState<Drift | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(true);
  const [deployed, setDeployed] = useState<string | null>(null);

  async function check() {
    setChecking(true); setError(null);
    try {
      setDrift(await api<Drift>(endpoint));
    } catch (err) {
      setDrift(null);
      setError(apiErrorCode(err) === "repository_required"
        ? "Link this project's GitHub repository to check for missed pushes."
        : err instanceof Error ? err.message : "Could not check the branch.");
    } finally {
      setChecking(false);
    }
  }

  useEffect(() => {
    let alive = true;
    void (async () => {
      setChecking(true);
      try {
        const data = await api<Drift>(endpoint);
        if (alive) setDrift(data);
      } catch (err) {
        if (alive) {
          setError(apiErrorCode(err) === "repository_required"
            ? "Link this project's GitHub repository to check for missed pushes."
            : err instanceof Error ? err.message : "Could not check the branch.");
        }
      } finally {
        if (alive) setChecking(false);
      }
    })();
    return () => { alive = false; };
  }, [endpoint]);

  async function deployHead() {
    if (!drift) throw new Error("Check the branch again first.");
    const body = driftDeployBody(drift.headSha);
    if (!body.ok) throw new Error(body.error);
    const result = await api<{ deploymentId: string | null; alreadyCurrent: boolean }>(endpoint, { method: "POST", body: body.value });
    setDeployed(result.alreadyCurrent ? "That commit is already live." : "Deploying the missed commit.");
    if (result.deploymentId) router.push(`/projects/${slug}/deployments/${result.deploymentId}`);
    else router.refresh();
  }

  return (
    <Card
      id="repository-drift-heading"
      title="Missed GitHub pushes"
      description="Compare the production branch on GitHub with the last deploy. Use this when a push did not start a deployment."
    >
      <div className="space-y-3 text-sm">
        {drift ? (
          <p>
            <span className="font-mono">{drift.branch}</span> is at <span className="font-mono">{short(drift.headSha)}</span>;
            the last deploy is <span className="font-mono">{short(drift.deployedSha)}</span>.{" "}
            {drift.needsDeployment ? "A newer commit has not been deployed." : "Production is up to date."}
          </p>
        ) : null}
        {checking && !drift && !error ? <p className="text-muted-foreground">Checking the branch…</p> : null}
        {error ? <Alert role="alert" tone={error.startsWith("Link") ? "note" : "error"}>{error}</Alert> : null}
        {deployed ? <Alert role="status" tone="success">{deployed}</Alert> : null}
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" disabled={checking} onClick={() => void check()}>Check again</Button>
          {drift?.needsDeployment ? (
            <ConfirmDialog
              trigger={<Button disabled={checking || appStopped}>Deploy {short(drift.headSha)}</Button>}
              title={`Deploy ${short(drift.headSha)} to production?`}
              description="This starts a production deploy of the exact commit shown. If the branch has moved since this check, Egg refuses and you check again."
              confirmLabel="Deploy commit"
              pendingLabel="Starting…"
              onConfirm={deployHead}
            />
          ) : null}
        </div>
        {appStopped && drift?.needsDeployment ? <p className="text-muted-foreground">{APP_STOPPED_HINT}</p> : null}
      </div>
    </Card>
  );
}
